import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  ADMIN_ACCOUNT_MESSAGE,
  ANOTHER_TOOL_MESSAGE,
  LINUX_ROOT_CONTROL,
  MAC_CONTROL,
  MAC_HELPER,
  MAC_HELPER_DIR,
  NativeLauncher,
  PERMISSION_MESSAGE,
  PKEXEC_PATHS,
  SELF_CONFLICT_MESSAGE,
  WINDOWS_UNSUPPORTED_MESSAGE,
  adoptedHelper,
  connectOnlyLauncher,
  exitStatus,
  helperLocation,
  pkexecPath,
  type AdminOutcome,
  type FileFacts,
  type HelperEnvironment,
  type PlatformLauncher
} from '../src/main/network/merge/elevate'
import {
  mountOf,
  needsStaging,
  othersCanReplace,
  parseMountinfo,
  stageHelper
} from '../src/main/network/merge/linuxStage'
import {
  MAC_SUDOERS,
  appleScriptString,
  macAdminAppleScript,
  macRemoveShellScript,
  macRootOnlyDirectoryLine,
  macSetupShellScript,
  macSudoersContent,
  osascriptOutcome
} from '../src/main/network/merge/macInstall'

function environment(overrides: Partial<HelperEnvironment>): HelperEnvironment {
  return {
    platform: 'linux',
    arch: 'x64',
    helperVersion: 'netd-0123456789ab',
    packaged: false,
    resourcesPath: '/nonexistent/resources',
    appRoot: '/nonexistent/app',
    env: {},
    ...overrides
  }
}

test.describe('helperLocation', () => {
  let root: string

  test.beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lychee-elevate-'))
  })

  test.afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('a development build uses build/netd/<os>-<arch>', () => {
    const binary = join(root, 'build', 'netd', 'linux-arm64', 'lychee-netd')
    mkdirSync(join(root, 'build', 'netd', 'linux-arm64'), { recursive: true })
    writeFileSync(binary, '', { mode: 0o755 })
    expect(helperLocation(environment({ arch: 'arm64', appRoot: root }))).toEqual({
      binary,
      bundled: binary
    })
    expect(helperLocation(environment({ arch: 'x64', appRoot: root }))).toMatchObject({
      kind: 'failed',
      status: 'unsupported'
    })
  })

  test('a packaged Linux build prefers the system copy, then resources/helper', () => {
    const packaged = join(root, 'resources', 'helper', 'lychee-netd')
    mkdirSync(join(root, 'resources', 'helper'), { recursive: true })
    writeFileSync(packaged, '', { mode: 0o755 })
    const env = environment({ packaged: true, resourcesPath: join(root, 'resources') })
    expect(helperLocation(env)).toEqual({ binary: packaged, bundled: packaged })
  })

  test('a Linux helper of another version names the copy it checked', async () => {
    const binary = join(root, 'build', 'netd', 'linux-arm64', 'lychee-netd')
    mkdirSync(join(root, 'build', 'netd', 'linux-arm64'), { recursive: true })
    writeFileSync(binary, '', { mode: 0o755 })
    const asked: string[] = []
    const launcher = new NativeLauncher(environment({ arch: 'arm64', appRoot: root }), () => {}, {
      reportedVersion: async (path) => {
        asked.push(path)
        return 'netd-a1b2c3d4e5f6'
      },
      pkexec: () => {
        throw new Error('nothing starts a helper of another version')
      }
    })
    // A development build carries build/netd's copy, which nothing installed.
    expect(await launcher.launch()).toEqual({
      kind: 'failed',
      status: 'out_of_date',
      message:
        'the bundled network helper is version netd-a1b2c3d4e5f6; this Lychee needs netd-0123456789ab'
    })
    expect(asked).toEqual([binary])
  })

  test('a Linux helper this user may not execute is passed over', () => {
    test.skip(
      process.platform === 'win32',
      'Windows has no Unix execute bit, so a mode 0644 file is still runnable'
    )
    const packaged = join(root, 'resources', 'helper', 'lychee-netd')
    mkdirSync(join(root, 'resources', 'helper'), { recursive: true })
    writeFileSync(packaged, '', { mode: 0o644 })
    const env = environment({ packaged: true, resourcesPath: join(root, 'resources') })
    expect(helperLocation(env)).toMatchObject({ kind: 'failed', status: 'unsupported' })
    chmodSync(packaged, 0o750)
    expect(helperLocation(env)).toEqual({ binary: packaged, bundled: packaged })
  })

  test('Windows on ARM and a build without the helper are unsupported', () => {
    expect(helperLocation(environment({ platform: 'win32', arch: 'arm64' }))).toMatchObject({
      kind: 'failed',
      status: 'unsupported',
      message: expect.stringContaining('Windows on ARM')
    })
    expect(
      helperLocation(environment({ platform: 'win32', packaged: true, resourcesPath: root }))
    ).toMatchObject({ kind: 'failed', status: 'unsupported' })
    const binary = join(root, 'build', 'netd', 'win-x64', 'lychee-netd.exe')
    mkdirSync(join(root, 'build', 'netd', 'win-x64'), { recursive: true })
    writeFileSync(binary, '')
    expect(helperLocation(environment({ platform: 'win32', appRoot: root }))).toEqual({ binary })
  })

  test('macOS installs the bundled helper to the root-owned path', () => {
    expect(helperLocation(environment({ platform: 'darwin' }))).toMatchObject({
      kind: 'failed',
      status: 'unsupported'
    })
    const bundled = join(root, 'resources', 'helper', 'lychee-netd')
    mkdirSync(join(root, 'resources', 'helper'), { recursive: true })
    writeFileSync(bundled, '')
    expect(
      helperLocation(
        environment({ platform: 'darwin', packaged: true, resourcesPath: join(root, 'resources') })
      )
    ).toEqual({ binary: MAC_HELPER, bundled })
  })

  test('other platforms are unsupported', () => {
    expect(helperLocation(environment({ platform: 'freebsd' }))).toMatchObject({
      kind: 'failed',
      status: 'unsupported'
    })
  })
})

test.describe('exitStatus', () => {
  const exit = (code: number | null): { code: number | null; signal: null } => ({
    code,
    signal: null
  })

  test('maps the helper exit codes of spec section 2.7', () => {
    expect(exitStatus(exit(2), 'usage: lychee-netd serve --control <path>\n', 'linux')).toEqual({
      status: 'unavailable',
      message: 'usage: lychee-netd serve --control <path>'
    })
    expect(exitStatus(exit(3), 'error: the network helper needs root\n', 'linux')).toEqual({
      status: 'not_installed',
      message: 'the network helper needs root'
    })
    expect(exitStatus(exit(4), '', 'linux')).toEqual({
      status: 'another_tool',
      message: ANOTHER_TOOL_MESSAGE
    })
    expect(exitStatus(exit(5), 'bind: address already in use\n', 'win32').status).toBe(
      'unavailable'
    )
    expect(exitStatus(exit(6), 'needs_admin: not elevated\n', 'win32')).toEqual({
      status: 'needs_admin',
      message: ADMIN_ACCOUNT_MESSAGE
    })
  })

  test('maps declined elevation prompts to needs_permission', () => {
    for (const code of [126, 127, 1223]) {
      expect(exitStatus(exit(code), '', 'linux').status).toBe('needs_permission')
    }
    expect(exitStatus(exit(-128), 'User canceled.', 'darwin')).toEqual({
      status: 'needs_permission',
      message: PERMISSION_MESSAGE
    })
    expect(exitStatus(exit(1), 'sudo: a password is required\n', 'darwin')).toEqual({
      status: 'not_installed',
      message: 'sudo: a password is required'
    })
    expect(exitStatus(exit(1), 'route add: something broke\n', 'darwin')).toEqual({
      status: 'unavailable',
      message: 'route add: something broke'
    })
    expect(exitStatus(exit(1), '', 'linux')).toEqual({
      status: 'unavailable',
      message: 'the network helper exited with code 1'
    })
  })

  test("exit 4 from lychee-netd's own lock is the last session's helper, not another tool", () => {
    expect(exitStatus(exit(4), 'error: lychee-netd is already running\n', 'linux')).toEqual({
      status: 'another_tool',
      message: SELF_CONFLICT_MESSAGE,
      selfConflict: true
    })
    const other = exitStatus(exit(4), 'another connection-merging tool is running\n', 'darwin')
    expect(other).toEqual({ status: 'another_tool', message: ANOTHER_TOOL_MESSAGE })
    expect(other.selfConflict ?? false).toBe(false)
  })

  test('pkexec that cannot open the helper is unavailable, not a declined prompt', () => {
    const stderr =
      'Error accessing /tmp/.mount_LycheeX/resources/helper/lychee-netd: Permission denied\n'
    expect(exitStatus(exit(127), stderr, 'linux')).toEqual({
      status: 'unavailable',
      message: 'Error accessing /tmp/.mount_LycheeX/resources/helper/lychee-netd: Permission denied'
    })
    expect(exitStatus(exit(127), 'Not authorized.\n', 'linux').status).toBe('needs_permission')
  })

  test('uses the last meaningful stderr line, never the listening line', () => {
    expect(
      exitStatus(exit(null), 'listening on /run/lychee-netd/netd.sock\n\n', 'linux').message
    ).toBe('the network helper could not be started')
    expect(exitStatus({ code: null, signal: 'SIGKILL' }, '', 'linux').message).toBe(
      'the network helper was stopped by SIGKILL'
    )
    const long = 'x'.repeat(300)
    expect(exitStatus(exit(5), `first\nerror:   ${long}\n`, 'linux').message).toBe(
      long.slice(0, 200)
    )
  })
})

test.describe('pkexec', () => {
  test('comes from a fixed list of absolute paths, the first that can be run', () => {
    expect(PKEXEC_PATHS).toEqual(['/usr/bin/pkexec', '/run/wrappers/bin/pkexec'])
    expect(PKEXEC_PATHS.every((path) => isAbsolute(path))).toBe(true)
    const asked: string[] = []
    const nixos = pkexecPath((path) => {
      asked.push(path)
      return path === '/run/wrappers/bin/pkexec'
    })
    expect(nixos).toBe('/run/wrappers/bin/pkexec')
    expect(asked).toEqual(PKEXEC_PATHS)
    expect(pkexecPath(() => true)).toBe('/usr/bin/pkexec')
    expect(pkexecPath(() => false)).toBeNull()
  })

  test.describe('the Linux launcher', () => {
    test.skip(process.platform !== 'linux', 'the fake helper and pkexec are shell scripts')
    let root: string
    let helper: string
    let onPath: string
    let fixed: string

    test.beforeEach(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'lychee-pkexec-')))
      helper = join(root, 'build', 'netd', 'linux-x64', 'lychee-netd')
      onPath = join(root, 'path', 'pkexec')
      fixed = join(root, 'fixed', 'pkexec')
      mkdirSync(join(root, 'build', 'netd', 'linux-x64'), { recursive: true })
      mkdirSync(join(root, 'path'))
      mkdirSync(join(root, 'fixed'))
      // 0700, as logind makes $XDG_RUNTIME_DIR: with the default mode a umask of 002 would leave
      // it group-writable, and staging the AppImage's helper there would be refused.
      mkdirSync(join(root, 'run'), { mode: 0o700 })
      writeFileSync(
        helper,
        [
          '#!/bin/bash',
          'case $1 in',
          "  version) echo 'lychee-netd netd-0123456789ab' ;;",
          "  serve) echo 'error: the network helper needs root' >&2; exit 3 ;;",
          'esac'
        ].join('\n'),
        { mode: 0o755 }
      )
      writeFileSync(onPath, `#!/bin/bash\necho ran > '${join(root, 'path-ran')}'\n`, {
        mode: 0o755
      })
      writeFileSync(fixed, `#!/bin/bash\necho "$@" > '${join(root, 'fixed-argv')}'\nexit 127\n`, {
        mode: 0o755
      })
    })

    test.afterEach(() => {
      rmSync(root, { recursive: true, force: true })
    })

    function launcher(pkexec: () => string | null): NativeLauncher {
      const env = environment({
        appRoot: root,
        env: { PATH: join(root, 'path'), XDG_RUNTIME_DIR: join(root, 'run') }
      })
      return new NativeLauncher(env, () => {}, { pkexec })
    }

    test('without pkexec at a fixed path the launch fails, whatever PATH holds', async () => {
      expect(await launcher(() => null).launch()).toEqual({
        kind: 'failed',
        status: 'not_installed',
        message: 'the network helper needs pkexec, which is not installed'
      })
      expect(existsSync(join(root, 'path-ran'))).toBe(false)
    })

    test('the pkexec at the fixed path starts the helper on the root control socket', async () => {
      expect(await launcher(() => fixed).launch()).toMatchObject({
        kind: 'failed',
        status: 'needs_permission'
      })
      expect(readFileSync(join(root, 'fixed-argv'), 'utf8')).toBe(
        `${helper} serve --control /run/lychee-netd/netd.sock\n`
      )
      expect(existsSync(join(root, 'path-ran'))).toBe(false)
    })

    function fakeHelper(serve: string): void {
      writeFileSync(
        helper,
        [
          '#!/bin/bash',
          'case $1 in',
          "  version) echo 'lychee-netd netd-0123456789ab' ;;",
          `  serve) ${serve} ;;`,
          'esac'
        ].join('\n')
      )
    }

    test('a helper with capabilities counts as running once its socket appears', async () => {
      const listen = [
        'const path = process.argv[1]',
        "require('node:fs').mkdirSync(require('node:path').dirname(path), { recursive: true })",
        "require('node:net').createServer().listen(path)",
        'setTimeout(() => {}, 10000)'
      ].join('; ')
      fakeHelper(`exec '${process.execPath}' -e "${listen}" "$3"`)
      const result = await launcher(() => fixed).launch()
      expect(result).toMatchObject({
        kind: 'launched',
        path: join(root, 'run', 'lychee', 'netd.sock')
      })
      // Nothing asks for a password, so Lychee waits no longer than for any helper.
      expect(result).not.toHaveProperty('prompting')
      if (result.kind !== 'launched') throw new Error('unreachable')
      result.process.kill()
      await result.process.exited
      expect(existsSync(join(root, 'fixed-argv'))).toBe(false)
    })

    test('a pkexec still showing its prompt when the launch returns is a prompting launch', async () => {
      const asking = join(root, 'fixed', 'pkexec-asking')
      writeFileSync(
        asking,
        `#!/bin/bash\necho "$@" > '${join(root, 'fixed-argv')}'\nexec /bin/sleep 30\n`,
        { mode: 0o755 }
      )
      const result = await launcher(() => asking).launch()
      expect(result).toMatchObject({ kind: 'launched', path: LINUX_ROOT_CONTROL, prompting: true })
      if (result.kind !== 'launched') throw new Error('unreachable')
      expect(readFileSync(join(root, 'fixed-argv'), 'utf8')).toBe(
        `${helper} serve --control /run/lychee-netd/netd.sock\n`
      )
      // Stopping the launch ends pkexec, and with it the prompt.
      result.process.kill()
      expect(await result.process.exited).toEqual({ code: null, signal: 'SIGTERM' })
    })

    test('a helper that refuses slowly still falls back to pkexec, despite a stale socket', async () => {
      const socket = join(root, 'run', 'lychee', 'netd.sock')
      mkdirSync(join(root, 'run', 'lychee'), { mode: 0o700 })
      const listen = `require('node:net').createServer().listen(process.argv[1], () => console.log('up'))`
      const crashed = spawn(process.execPath, ['-e', listen, socket], {
        stdio: ['ignore', 'pipe', 'ignore']
      })
      await new Promise((resolve) => crashed.stdout?.once('data', resolve))
      crashed.kill('SIGKILL')
      await new Promise((resolve) => crashed.once('exit', resolve))
      expect(lstatSync(socket).isSocket()).toBe(true)
      fakeHelper("/bin/sleep 1.5; echo 'error: the network helper needs root' >&2; exit 3")
      expect(await launcher(() => fixed).launch()).toMatchObject({
        kind: 'failed',
        status: 'needs_permission'
      })
      expect(readFileSync(join(root, 'fixed-argv'), 'utf8')).toBe(
        `${helper} serve --control /run/lychee-netd/netd.sock\n`
      )
    })

    test('pkexec that cannot open the helper reports unavailable', async () => {
      const denied = join(root, 'fixed', 'pkexec-denied')
      writeFileSync(
        denied,
        '#!/bin/bash\necho "Error accessing $1: Permission denied" >&2\nexit 127\n',
        { mode: 0o755 }
      )
      expect(await launcher(() => denied).launch()).toEqual({
        kind: 'failed',
        status: 'unavailable',
        message: `Error accessing ${helper}: Permission denied`
      })
    })

    function appImage(pkexec: string): { launcher: NativeLauncher; appdir: string } {
      const appdir = join(root, 'mount')
      mkdirSync(join(appdir, 'resources', 'helper'), { recursive: true })
      writeFileSync(join(appdir, 'resources', 'helper', 'lychee-netd'), readFileSync(helper), {
        mode: 0o755
      })
      const env = environment({
        packaged: true,
        resourcesPath: join(appdir, 'resources'),
        env: {
          PATH: join(root, 'path'),
          APPDIR: appdir,
          APPIMAGE: join(root, 'Lychee.AppImage'),
          XDG_RUNTIME_DIR: join(root, 'run')
        }
      })
      return { launcher: new NativeLauncher(env, () => {}, { pkexec: () => pkexec }), appdir }
    }

    test('an AppImage hands pkexec a copy of the helper from outside its mount', async () => {
      const { launcher: appLauncher, appdir } = appImage(fixed)
      expect(await appLauncher.launch()).toMatchObject({
        kind: 'failed',
        status: 'needs_permission'
      })
      const [staged, ...rest] = readFileSync(join(root, 'fixed-argv'), 'utf8').trim().split(' ')
      expect(staged.startsWith(appdir)).toBe(false)
      expect(staged).toBe(join(root, 'run', 'lychee-helper', 'lychee-netd-netd-0123456789ab'))
      expect(rest).toEqual(['serve', '--control', LINUX_ROOT_CONTROL])
      expect(readFileSync(staged)).toEqual(readFileSync(helper))
    })

    test('an AppImage whose helper cannot be copied fails before pkexec runs', async () => {
      symlinkSync(join(root, 'path'), join(root, 'run', 'lychee-helper'))
      const { launcher: appLauncher } = appImage(fixed)
      expect(await appLauncher.launch()).toMatchObject({
        kind: 'failed',
        status: 'unavailable',
        message: expect.stringContaining('could not copy the network helper out of the AppImage')
      })
      expect(existsSync(join(root, 'fixed-argv'))).toBe(false)
    })
  })
})

test.describe('staging the helper outside an AppImage', () => {
  test.skip(process.platform === 'win32', 'the copy is checked with Unix owners and modes')
  let root: string
  let source: string
  const version = async (): Promise<string> => 'netd-0123456789ab'
  const rootMount = '1 0 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n'

  test.beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'lychee-stage-')))
    source = join(root, 'mount', 'resources', 'helper', 'lychee-netd')
    mkdirSync(join(root, 'mount', 'resources', 'helper'), { recursive: true })
    writeFileSync(source, randomBytes(64 * 1024), { mode: 0o755 })
    mkdirSync(join(root, 'run'), { mode: 0o700 })
  })

  test.afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  test('only a helper inside the AppImage or on a FUSE mount is staged', () => {
    const env = { APPIMAGE: join(root, 'Lychee.AppImage'), APPDIR: join(root, 'mount') }
    expect(needsStaging(source, env, rootMount)).toBe(true)
    expect(needsStaging(join(root, 'elsewhere', 'lychee-netd'), env, rootMount)).toBe(false)
    expect(needsStaging(source, { APPDIR: env.APPDIR }, rootMount)).toBe(false)
    const fuse = `${rootMount}40 1 0:50 / ${join(root, 'mount')} ro,nosuid,nodev - fuse.Lychee.AppImage Lychee.AppImage ro\n`
    expect(needsStaging(source, {}, fuse)).toBe(true)
    expect(needsStaging(join(root, 'run', 'lychee-netd'), {}, fuse)).toBe(false)
  })

  test('mountinfo is read by its fields, with escaped spaces and stacked mounts', () => {
    const mounts = parseMountinfo(
      [
        '1 0 8:1 / / rw - ext4 /dev/sda1 rw',
        '36 1 98:0 /mnt1 /mnt/with\\040space rw,noatime master:1 - ext3 /dev/root rw',
        '37 36 0:40 / /mnt/with\\040space rw,noexec shared:2 master:3 - tmpfs tmpfs rw',
        ''
      ].join('\n')
    )
    expect(mounts[1]).toEqual({
      point: '/mnt/with space',
      options: ['rw', 'noatime'],
      fstype: 'ext3'
    })
    expect(mountOf('/mnt/with space/x', mounts)).toEqual(mounts[2])
    expect(mountOf('/mnt/with spaces', mounts)).toEqual(mounts[0])
  })

  test('the copy is byte for byte the helper, 0755 in a 0700 $XDG_RUNTIME_DIR/lychee-helper', async () => {
    const dir = join(root, 'run', 'lychee-helper')
    mkdirSync(dir, { mode: 0o755 })
    writeFileSync(join(dir, 'lychee-netd-netd-a1b2c3d4e5f6'), 'the copy of an older version')
    const asked: string[] = []
    const staged = await stageHelper(
      source,
      'netd-0123456789ab',
      { XDG_RUNTIME_DIR: join(root, 'run') },
      async (binary) => {
        asked.push(binary)
        return 'netd-0123456789ab'
      },
      rootMount
    )
    expect(staged).toBe(join(dir, 'lychee-netd-netd-0123456789ab'))
    expect(readFileSync(staged)).toEqual(readFileSync(source))
    expect(lstatSync(staged).mode & 0o777).toBe(0o755)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(readdirSync(dir)).toEqual(['lychee-netd-netd-0123456789ab'])
    expect(asked).toEqual([staged])
  })

  test('a runtime directory mounted noexec falls back to the cache directory', async () => {
    const noexec = `${rootMount}2 1 0:30 / ${join(root, 'run')} rw,nosuid,nodev,noexec - tmpfs tmpfs rw\n`
    const env = { XDG_RUNTIME_DIR: join(root, 'run'), XDG_CACHE_HOME: join(root, 'cache') }
    const staged = await stageHelper(source, 'netd-0123456789ab', env, version, noexec)
    expect(staged).toBe(join(root, 'cache', 'lychee', 'helper', 'lychee-netd-netd-0123456789ab'))
    expect(statSync(join(root, 'cache', 'lychee', 'helper')).mode & 0o777).toBe(0o700)
    expect(readFileSync(staged)).toEqual(readFileSync(source))
  })

  test('a cache directory other members of its group can write is refused', async () => {
    // umask 002 and a shared primary group leave ~/.cache like this. Another member could rename
    // the chain away after the check and put their own binary where pkexec runs it as root.
    const noexec = `${rootMount}2 1 0:30 / ${join(root, 'run')} rw,nosuid,nodev,noexec - tmpfs tmpfs rw\n`
    const cache = join(root, 'cache')
    mkdirSync(cache)
    chmodSync(cache, 0o775)
    const env = { XDG_RUNTIME_DIR: join(root, 'run'), XDG_CACHE_HOME: cache }
    await expect(stageHelper(source, 'netd-0123456789ab', env, version, noexec)).rejects.toThrow(
      `${cache} is writable by other users`
    )
    expect(existsSync(join(cache, 'lychee'))).toBe(false)
    chmodSync(cache, 0o777)
    await expect(stageHelper(source, 'netd-0123456789ab', env, version, noexec)).rejects.toThrow(
      `${cache} is writable by other users`
    )
    // The sticky bit lets only an entry's owner rename it, as in /tmp.
    chmodSync(cache, 0o1777)
    const staged = await stageHelper(source, 'netd-0123456789ab', env, version, noexec)
    expect(staged).toBe(join(cache, 'lychee', 'helper', 'lychee-netd-netd-0123456789ab'))
  })

  test('group write is allowed only on a sticky directory or one of root and group 0', () => {
    const user = 1000
    expect(othersCanReplace({ mode: 0o40755, uid: user, gid: 100 })).toBe(false)
    expect(othersCanReplace({ mode: 0o40700, uid: user, gid: 100 })).toBe(false)
    expect(othersCanReplace({ mode: 0o40775, uid: user, gid: 100 })).toBe(true)
    // Nothing tells a group that holds only this user from a shared one.
    expect(othersCanReplace({ mode: 0o42775, uid: user, gid: user })).toBe(true)
    expect(othersCanReplace({ mode: 0o40757, uid: user, gid: 100 })).toBe(true)
    expect(othersCanReplace({ mode: 0o41775, uid: user, gid: 100 })).toBe(false)
    expect(othersCanReplace({ mode: 0o41777, uid: 0, gid: 0 })).toBe(false)
    expect(othersCanReplace({ mode: 0o40775, uid: 0, gid: 0 })).toBe(false)
    expect(othersCanReplace({ mode: 0o40775, uid: 0, gid: 100 })).toBe(true)
    expect(othersCanReplace({ mode: 0o40777, uid: 0, gid: 0 })).toBe(true)
  })

  test('a link, a FUSE directory, a wrong version or an odd version name is refused', async () => {
    const env = { XDG_RUNTIME_DIR: join(root, 'run') }
    symlinkSync(join(root, 'mount'), join(root, 'run', 'lychee-helper'))
    await expect(stageHelper(source, 'netd-0123456789ab', env, version, rootMount)).rejects.toThrow(
      /lychee-helper is a symbolic link/
    )
    rmSync(join(root, 'run', 'lychee-helper'))
    const fuse = `${rootMount}2 1 0:30 / ${join(root, 'run')} rw - fuse.gocryptfs crypt rw\n`
    await expect(stageHelper(source, 'netd-0123456789ab', env, version, fuse)).rejects.toThrow(
      /FUSE/
    )
    await expect(
      stageHelper(source, 'netd-0123456789ab', env, async () => '0.1.9', rootMount)
    ).rejects.toThrow(/reports version 0\.1\.9, not netd-0123456789ab/)
    expect(existsSync(join(root, 'run', 'lychee-helper', 'lychee-netd-netd-0123456789ab'))).toBe(
      false
    )
    await expect(
      stageHelper(source, '../netd-0123456789ab', env, version, rootMount)
    ).rejects.toThrow(/file name/)
  })
})

test('connectOnlyLauncher only names the control path', async () => {
  const result = await connectOnlyLauncher('/tmp/netd.sock').launch()
  expect(result).toMatchObject({ kind: 'launched', path: '/tmp/netd.sock' })
  if (result.kind !== 'launched') throw new Error('unreachable')
  expect(result.process.exit).toBeNull()
  expect(result.process.pid).toBeNull()
  expect(result.verify).toBeUndefined()
  result.process.kill()
})

test('a stale exit report from before launch is not an instant crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lychee-netd-exit-'))
  const sock = join(dir, 'netd.sock')
  const report = `${sock}.exit`
  let stop: (() => void) | undefined
  try {
    writeFileSync(report, '4\nstale crash\n')
    const old = new Date(Date.now() - 60 * 60 * 1000)
    utimesSync(report, old, old)
    const result = await connectOnlyLauncher(sock).launch()
    if (result.kind !== 'launched') throw new Error('unreachable')
    stop = () => result.process.kill()
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(result.process.exit).toBeNull()
    writeFileSync(report, '6\nneeds_admin: the process token is not elevated\n')
    await expect.poll(() => result.process.exit?.code ?? null, { timeout: 2000 }).toBe(6)
    expect(result.process.stderr).toContain('needs_admin')
  } finally {
    stop?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test.describe('macOS one-time setup', () => {
  const bundled = "/Applications/Lychee's Apps/Lychee.app/Contents/Resources/helper/lychee-netd"
  const comment = '# Written by Lychee: runner may start the network helper without a password.'
  const rule = `runner ALL=(root) NOPASSWD: ${MAC_HELPER} serve --control ${MAC_CONTROL}`
  const rootOnly = (dir: string): string =>
    `[ ! -L '${dir}' ] && [ -d '${dir}' ] && [ "$(/usr/bin/stat -f %u '${dir}')" = 0 ] && ` +
    `[ $((0$(/usr/bin/stat -f %Lp '${dir}') & 022)) -eq 0 ] || ` +
    `{ echo '${dir} is not a directory that only root can change' >&2; exit 1; }`
  const temp = `'${MAC_HELPER}.tmp'`

  test('the setup script checks, copies, and installs the rule only after visudo, then reads it back', () => {
    expect(macSetupShellScript({ user: 'runner', bundled }).split('\n')).toEqual([
      'set -e',
      `trap '/bin/rm -f ${MAC_HELPER}.tmp ${MAC_SUDOERS}.tmp ${MAC_SUDOERS}.check' EXIT`,
      rootOnly('/Library'),
      `/bin/mkdir -p -m 755 '${MAC_HELPER_DIR}'`,
      rootOnly(MAC_HELPER_DIR),
      `/bin/cp -X '/Applications/Lychee'\\''s Apps/Lychee.app/Contents/Resources/helper/lychee-netd' ${temp}`,
      `if /usr/bin/xattr -p com.apple.quarantine ${temp} >/dev/null 2>&1; then /usr/bin/xattr -d com.apple.quarantine ${temp}; fi`,
      `/usr/sbin/chown root:wheel ${temp}`,
      `/bin/chmod 755 ${temp}`,
      `/bin/mv -f ${temp} '${MAC_HELPER}'`,
      'umask 077',
      `/usr/bin/printf '%s\\n' '${comment}' '${rule}' > '${MAC_SUDOERS}.tmp'`,
      `/usr/sbin/visudo -cf '${MAC_SUDOERS}.tmp'`,
      `/usr/sbin/chown root:wheel '${MAC_SUDOERS}.tmp'`,
      `/bin/chmod 0440 '${MAC_SUDOERS}.tmp'`,
      `/bin/mv -f '${MAC_SUDOERS}.tmp' '${MAC_SUDOERS}'`,
      `/usr/bin/printf '%s\\n' '${comment}' '${rule}' > '${MAC_SUDOERS}.check'`,
      `/usr/bin/cmp -s '${MAC_SUDOERS}' '${MAC_SUDOERS}.check' || { /bin/rm -f '${MAC_SUDOERS}'; echo '${MAC_SUDOERS} does not hold the expected rule' >&2; exit 1; }`,
      `[ "$(/usr/bin/stat -f %u:%g:%Lp '${MAC_SUDOERS}')" = 0:0:440 ] || { /bin/rm -f '${MAC_SUDOERS}'; echo '${MAC_SUDOERS} is not owned by root:wheel with mode 0440' >&2; exit 1; }`
    ])
  })

  test('the remove script deletes the rule before the helper, its lock and its socket', () => {
    expect(macRemoveShellScript().split('\n')).toEqual([
      'set -e',
      `/bin/rm -f '${MAC_SUDOERS}' '${MAC_HELPER}' '/var/run/lychee-netd.lock'`,
      "/bin/rm -rf '/var/run/lychee-netd'"
    ])
  })

  test('the sudoers file is the two exact lines, with no wildcard', () => {
    expect(macSudoersContent('runner')).toBe(`${comment}\n${rule}\n`)
    expect(macSudoersContent('runner')).not.toMatch(/\*|SETENV|""/)
    expect(MAC_SUDOERS).toBe('/etc/sudoers.d/lychee-netd')
    for (const name of ['', 'not a user', 'root;id', 'a*b', "o'brien", 'user\nALL']) {
      expect(() => macSudoersContent(name)).toThrow(/simple account name/)
    }
    for (const name of ['ALL', 'ADMINS', 'A_1']) {
      expect(() => macSudoersContent(name)).toThrow(/ALL or an alias/)
    }
    expect(macSudoersContent('first.last')).toContain('first.last ALL=(root) NOPASSWD: ')
  })

  test('the rule the setup script prints is the sudoers content byte for byte', () => {
    test.skip(process.platform === 'win32', 'runs /bin/sh')
    const dir = mkdtempSync(join(tmpdir(), 'lychee-sudoers-'))
    try {
      const out = join(dir, 'rule')
      const line = macSetupShellScript({ user: 'runner', bundled })
        .split('\n')
        .find((step) => step.endsWith(`> '${MAC_SUDOERS}.check'`))
      expect(line).toBeTruthy()
      execFileSync('/bin/sh', ['-c', (line ?? '').replace(`'${MAC_SUDOERS}.check'`, `'${out}'`)])
      expect(readFileSync(out, 'utf8')).toBe(macSudoersContent('runner'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the directory check passes /Library and refuses a user directory and a link', () => {
    test.skip(process.platform !== 'darwin', 'stat -f is the BSD stat of macOS')
    const passes = (dir: string): boolean => {
      try {
        execFileSync('/bin/sh', ['-c', `set -e\n${macRootOnlyDirectoryLine(dir)}`], {
          stdio: 'ignore'
        })
        return true
      } catch {
        return false
      }
    }
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lychee-rootonly-')))
    try {
      symlinkSync('/Library', join(dir, 'link'))
      expect(passes('/Library')).toBe(true)
      expect(passes(dir)).toBe(false)
      expect(passes(join(dir, 'link'))).toBe(false)
      expect(passes('/private/tmp')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test.describe('the macOS launcher', () => {
  let root: string
  let bundled: string

  test.beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lychee-darwin-'))
    bundled = join(root, 'resources', 'helper', 'lychee-netd')
    mkdirSync(join(root, 'resources', 'helper'), { recursive: true })
    writeFileSync(bundled, '')
  })

  test.afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  type Fact = Partial<{ uid: number; mode: number; file: boolean; link: boolean }>

  function facts(overrides: Record<string, Fact | null> = {}): (path: string) => FileFacts {
    return (path) => {
      const fact = overrides[path]
      if (fact === null) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      const file = fact?.file ?? path === MAC_HELPER
      return {
        uid: fact?.uid ?? 0,
        mode: fact?.mode ?? 0o755,
        isFile: () => file,
        isDirectory: () => !file,
        isSymbolicLink: () => fact?.link ?? false
      }
    }
  }

  function mac(options: {
    lstat?: (path: string) => FileFacts
    version?: string | null
    rule?: boolean
    admin?: AdminOutcome
  }): {
    launcher: NativeLauncher
    calls: { admin: string[]; sudo: string[][]; versions: string[] }
  } {
    const calls = { admin: [] as string[], sudo: [] as string[][], versions: [] as string[] }
    const env = environment({
      platform: 'darwin',
      packaged: true,
      resourcesPath: join(root, 'resources')
    })
    const launcher = new NativeLauncher(env, () => {}, {
      lstat: options.lstat ?? facts(),
      runAsAdmin: async (script) => {
        calls.admin.push(script)
        return options.admin ?? { code: 0, stderr: '' }
      },
      succeeds: async (command, args) => {
        calls.sudo.push([command, ...args])
        return options.rule ?? true
      },
      reportedVersion: async (binary) => {
        calls.versions.push(binary)
        return options.version === undefined ? 'netd-0123456789ab' : options.version
      },
      pkexec: () => {
        throw new Error('pkexec is not used on macOS')
      }
    })
    return { launcher, calls }
  }

  const sudoList = ['/usr/bin/sudo', '-n', '-l', MAC_HELPER, 'serve', '--control', MAC_CONTROL]

  test('a helper that is missing or not root-only is not set up, and nothing prompts', async () => {
    const unsafe: Record<string, Fact | null>[] = [
      { [MAC_HELPER]: null },
      { [MAC_HELPER]: { uid: 501 } },
      { [MAC_HELPER]: { mode: 0o775 } },
      { [MAC_HELPER]: { file: false } },
      { [MAC_HELPER_DIR]: { link: true } },
      { '/Library': { mode: 0o777 } },
      { '/': { uid: 501 } }
    ]
    for (const overrides of unsafe) {
      const { launcher, calls } = mac({ lstat: facts(overrides) })
      expect(await launcher.launch()).toEqual({
        kind: 'failed',
        status: 'not_installed',
        message: 'the network helper is not set up'
      })
      expect(calls).toEqual({ admin: [], sudo: [], versions: [] })
    }
  })

  test('a helper of another version is out of date, before sudo is asked', async () => {
    const { launcher, calls } = mac({ version: 'netd-a1b2c3d4e5f6' })
    expect(await launcher.launch()).toEqual({
      kind: 'failed',
      status: 'out_of_date',
      message:
        'the installed network helper is version netd-a1b2c3d4e5f6; this Lychee needs netd-0123456789ab'
    })
    expect(calls).toEqual({ admin: [], sudo: [], versions: [MAC_HELPER] })
  })

  test('without a sudoers rule for the exact command line the helper is not set up', async () => {
    const { launcher, calls } = mac({ rule: false })
    expect(await launcher.launch()).toEqual({
      kind: 'failed',
      status: 'not_installed',
      message: 'the network helper is not set up for this user'
    })
    expect(calls.sudo).toEqual([sudoList])
    expect(calls.admin).toEqual([])
  })

  test('install runs the setup script behind one prompt and requires the rule afterwards', async () => {
    test.skip(
      process.platform === 'win32',
      'the rule names this account; Windows names may hold spaces'
    )
    const { launcher, calls } = mac({})
    expect(await launcher.install?.()).toEqual({ kind: 'installed' })
    expect(calls.admin).toEqual([macSetupShellScript({ user: userInfo().username, bundled })])
    expect(calls.sudo).toEqual([sudoList])

    expect(
      await mac({ admin: { code: -128, stderr: 'User canceled.' } }).launcher.install?.()
    ).toEqual({ kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE })
    const refused = mac({
      admin: {
        code: 1,
        stderr: '/Library/PrivilegedHelperTools is not a directory that only root can change'
      }
    })
    expect(await refused.launcher.install?.()).toEqual({
      kind: 'failed',
      status: 'unavailable',
      message: '/Library/PrivilegedHelperTools is not a directory that only root can change'
    })
    expect(refused.calls.sudo).toEqual([])
    expect(await mac({ rule: false }).launcher.install?.()).toMatchObject({
      kind: 'failed',
      status: 'unavailable',
      message: expect.stringContaining('/etc/sudoers.d')
    })
    // A bundled helper that cannot be run here is installed as before; the launch checks the copy.
    const unknown = mac({ version: null })
    expect(await unknown.launcher.install?.()).toEqual({ kind: 'installed' })
    expect(unknown.calls.versions).toEqual([bundled])
  })

  // A development build's build/netd copy can be older than the source Lychee was built from.
  test('a bundled helper of another version is refused before the prompt', async () => {
    const { launcher, calls } = mac({ version: 'netd-a1b2c3d4e5f6' })
    expect(await launcher.install?.()).toEqual({
      kind: 'failed',
      status: 'unavailable',
      message:
        'the bundled network helper is version netd-a1b2c3d4e5f6; this Lychee needs netd-0123456789ab'
    })
    expect(calls).toEqual({ admin: [], sudo: [], versions: [bundled] })
  })

  test('uninstall runs the remove script behind one prompt', async () => {
    const { launcher, calls } = mac({})
    expect(await launcher.uninstall?.()).toEqual({ kind: 'removed' })
    expect(calls.admin).toEqual([macRemoveShellScript()])
    expect(await mac({ admin: { code: -128, stderr: '' } }).launcher.uninstall?.()).toMatchObject({
      status: 'needs_permission'
    })
  })

  test('only macOS has a setup step of its own', () => {
    expect(new NativeLauncher(environment({ platform: 'linux' })).install).toBeUndefined()
    expect(new NativeLauncher(environment({ platform: 'linux' })).uninstall).toBeUndefined()
    expect(new NativeLauncher(environment({ platform: 'win32' })).install).toBeUndefined()
  })
})

test.describe('the Windows launcher', () => {
  let root: string
  let binary: string

  test.beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lychee-win32-'))
    binary = join(root, 'build', 'netd', 'win-x64', 'lychee-netd.exe')
    mkdirSync(join(root, 'build', 'netd', 'win-x64'), { recursive: true })
    writeFileSync(binary, '')
    mkdirSync(join(root, 'resources', 'helper'), { recursive: true })
    writeFileSync(join(root, 'resources', 'helper', 'lychee-netd.exe'), '')
  })

  test.afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function windowsEnv(overrides: Partial<HelperEnvironment> = {}): HelperEnvironment {
    return environment({
      platform: 'win32',
      appRoot: root,
      resourcesPath: join(root, 'resources'),
      env: { SystemRoot: join(root, 'no-windows') },
      ...overrides
    })
  }

  test('is unsupported unless a Windows launcher is given', async () => {
    for (const packaged of [false, true]) {
      const launcher = new NativeLauncher(windowsEnv({ packaged }))
      expect(await launcher.launch()).toEqual({
        kind: 'failed',
        status: 'unsupported',
        message: WINDOWS_UNSUPPORTED_MESSAGE
      })
      expect(await launcher.existing()).toEqual([])
      expect(launcher.install).toBeUndefined()
    }
    const knob = { SystemRoot: join(root, 'no-windows'), LYCHEE_NETD_WINDOWS: '1' }
    expect(await new NativeLauncher(windowsEnv({ packaged: true, env: knob })).launch()).toEqual({
      kind: 'failed',
      status: 'unsupported',
      message: WINDOWS_UNSUPPORTED_MESSAGE
    })
  })

  test('LYCHEE_NETD_WINDOWS=1 reaches the UAC launch in a development build only', async () => {
    test.skip(process.platform === 'win32', 'on Windows this would ask for UAC')
    const knob = { SystemRoot: join(root, 'no-windows'), LYCHEE_NETD_WINDOWS: '1' }
    expect(await new NativeLauncher(windowsEnv({ env: knob })).launch()).toMatchObject({
      kind: 'failed',
      status: 'unavailable',
      message: expect.stringContaining('cannot read the Windows user identity')
    })
  })

  test('the UAC launch is a prompting launch, since it returns while UAC still asks', async () => {
    test.skip(process.platform === 'win32', 'the fake whoami and PowerShell are shell scripts')
    // Both tools are found under SystemRoot only, so shims there stand in for them.
    const system32 = join(root, 'win', 'System32')
    const powershellDir = join(system32, 'WindowsPowerShell', 'v1.0')
    mkdirSync(powershellDir, { recursive: true })
    writeFileSync(
      join(system32, 'whoami.exe'),
      [
        '#!/bin/bash',
        'case $1 in',
        `  /user) echo '"pc\\someone","S-1-5-21-1-2-3-1001"' ;;`,
        `  /groups) echo '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"' ;;`,
        'esac'
      ].join('\n'),
      { mode: 0o755 }
    )
    // PowerShell still waiting for the UAC answer: it notes what it would elevate and keeps running.
    writeFileSync(
      join(powershellDir, 'powershell.exe'),
      `#!/bin/bash\necho "$LYCHEE_NETD_EXE $LYCHEE_NETD_CONTROL" > '${join(root, 'elevating')}'\nexec /bin/sleep 30\n`,
      { mode: 0o755 }
    )
    const knob = { SystemRoot: join(root, 'win'), LYCHEE_NETD_WINDOWS: '1' }
    const result = await new NativeLauncher(windowsEnv({ env: knob })).launch()
    const pipe = '\\\\.\\pipe\\lychee-netd-S-1-5-21-1-2-3-1001'
    expect(result).toMatchObject({ kind: 'launched', path: pipe, prompting: true })
    if (result.kind !== 'launched') throw new Error('unreachable')
    expect(readFileSync(join(root, 'elevating'), 'utf8')).toBe(`${binary} ${pipe}\n`)
    // Stopping the launch ends the PowerShell process that asked.
    result.process.kill()
    expect(await result.process.exited).toEqual({ code: null, signal: 'SIGTERM' })
  })

  test('a Windows launcher is handed every step', async () => {
    const seen: string[] = []
    const windows: PlatformLauncher = {
      launch: async (helper, env) => {
        seen.push(`launch ${helper} ${env.helperVersion}`)
        return { kind: 'failed', status: 'not_installed', message: 'not installed yet' }
      },
      install: async (helper) => {
        seen.push(`install ${helper}`)
        return { kind: 'installed' }
      },
      uninstall: async () => {
        seen.push('uninstall')
        return { kind: 'removed' }
      },
      existing: async () => [{ path: '\\\\.\\pipe\\lychee-netd-S-1-5-21-1' }]
    }
    const launcher = new NativeLauncher(windowsEnv(), () => {}, { windows })
    expect(await launcher.launch()).toEqual({
      kind: 'failed',
      status: 'not_installed',
      message: 'not installed yet'
    })
    expect(await launcher.install?.()).toEqual({ kind: 'installed' })
    expect(await launcher.uninstall?.()).toEqual({ kind: 'removed' })
    expect(await launcher.existing()).toEqual([{ path: '\\\\.\\pipe\\lychee-netd-S-1-5-21-1' }])
    expect(seen).toEqual([`launch ${binary} netd-0123456789ab`, `install ${binary}`, 'uninstall'])
    const arm = new NativeLauncher(windowsEnv({ arch: 'arm64' }), () => {}, { windows })
    expect(await arm.launch()).toMatchObject({
      status: 'unsupported',
      message: expect.stringContaining('Windows on ARM')
    })
  })
})

test('existing names the control paths a helper from an earlier session would serve', async () => {
  expect(await new NativeLauncher(environment({ platform: 'darwin' })).existing()).toEqual([
    { path: MAC_CONTROL }
  ])
  const runtime = join(tmpdir(), 'run-user-1000')
  expect(
    await new NativeLauncher(environment({ env: { XDG_RUNTIME_DIR: runtime } })).existing()
  ).toEqual([{ path: join(runtime, 'lychee', 'netd.sock') }, { path: LINUX_ROOT_CONTROL }])
  expect(
    await new NativeLauncher(environment({ env: { XDG_RUNTIME_DIR: 'relative' } })).existing()
  ).toEqual([{ path: LINUX_ROOT_CONTROL }])
  expect(await connectOnlyLauncher('/tmp/netd.sock').existing?.()).toEqual([
    { path: '/tmp/netd.sock', watch: expect.any(Function), connectOnly: true }
  ])
})

test('adoptedHelper follows a process it did not start and never stops it', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' })
  const pid = child.pid ?? 0
  const adopted = adoptedHelper(pid)
  expect(adopted.pid).toBe(pid)
  expect(adopted.stderr).toBe('')
  adopted.kill()
  await new Promise((resolve) => setTimeout(resolve, 700))
  expect(adopted.exit).toBeNull()
  expect(child.exitCode).toBeNull()
  expect(child.signalCode).toBeNull()
  expect(await adopted.exited).toEqual({ code: null, signal: null })
  expect(adopted.exit).toEqual({ code: null, signal: null })
  expect(adoptedHelper(0)).toMatchObject({ pid: null, exit: null })
})

test.describe('macOS administrator prompt', () => {
  test('the AppleScript quotes the shell script and asks with administrator privileges', () => {
    expect(appleScriptString('say "hi" \\ bye')).toBe('"say \\"hi\\" \\\\ bye"')
    const script = macAdminAppleScript("echo 'a'")
    expect(script).toBe(
      'do shell script "echo \'a\'" with administrator privileges with prompt "Lychee needs an administrator password to combine your connections."'
    )
  })

  test('the helper exit status is read back from osascript', () => {
    const one = { code: 1, signal: null }
    expect(osascriptOutcome(one, '32:120: execution error: User canceled. (-128)\n')).toEqual({
      exit: { code: -128, signal: null },
      stderr: 'User canceled.'
    })
    expect(
      osascriptOutcome(one, 'execution error: error: the network helper must run as root (3)')
    ).toEqual({
      exit: { code: 3, signal: null },
      stderr: 'error: the network helper must run as root'
    })
    expect(
      osascriptOutcome(one, 'execution error: The command exited with a non-zero status. (4)')
    ).toEqual({
      exit: { code: 4, signal: null },
      stderr: 'The command exited with a non-zero status.'
    })
    expect(osascriptOutcome({ code: 0, signal: null }, '')).toEqual({
      exit: { code: 0, signal: null },
      stderr: ''
    })
    expect(osascriptOutcome(one, 'something else entirely')).toEqual({
      exit: one,
      stderr: 'something else entirely'
    })
  })
})
