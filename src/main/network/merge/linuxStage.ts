import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

// An AppImage's runtime mounts it with FUSE as the user, without allow_other, and the kernel then
// refuses every other uid on the mount, root included: pkexec cannot open a helper inside it and
// exits 127 before it asks for a password. pkexec is given a copy on an ordinary filesystem instead.

export const STAGE_PREFIX = 'lychee-netd-'

const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const MOUNTINFO = '/proc/self/mountinfo'

export interface Mount {
  point: string
  options: string[]
  fstype: string
}

function readMountinfo(): string {
  try {
    return readFileSync(MOUNTINFO, 'utf8')
  } catch {
    return ''
  }
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function unescapeField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(parseInt(octal, 8))
  )
}

export function parseMountinfo(text: string): Mount[] {
  const mounts: Mount[] = []
  for (const line of text.split('\n')) {
    const fields = line.trim().split(' ')
    const separator = fields.indexOf('-', 6)
    if (fields.length < 7 || separator < 0 || separator + 1 >= fields.length) continue
    mounts.push({
      point: unescapeField(fields[4]),
      options: fields[5].split(','),
      fstype: fields[separator + 1]
    })
  }
  return mounts
}

export function mountOf(path: string, mounts: Mount[]): Mount | null {
  let found: Mount | null = null
  for (const mount of mounts) {
    const inside = mount.point === '/' || path === mount.point || path.startsWith(`${mount.point}/`)
    if (inside && (!found || mount.point.length >= found.point.length)) found = mount
  }
  return found
}

function underAppDir(binary: string, env: NodeJS.ProcessEnv): boolean {
  const appDir = env.APPDIR?.replace(/\/+$/, '')
  if (!env.APPIMAGE || !appDir || !isAbsolute(appDir)) return false
  return [binary, canonical(binary)].some((path) => path.startsWith(`${appDir}/`))
}

export function needsStaging(
  binary: string,
  env: NodeJS.ProcessEnv,
  mountinfo: string = readMountinfo()
): boolean {
  if (underAppDir(binary, env)) return true
  const mount = mountOf(canonical(binary), parseMountinfo(mountinfo))
  return mount !== null && mount.fstype.startsWith('fuse')
}

function stagingDirectories(env: NodeJS.ProcessEnv): string[] {
  const dirs: string[] = []
  const runtime = env.XDG_RUNTIME_DIR
  // Not $XDG_RUNTIME_DIR/lychee, which the helper creates and checks for its own socket.
  if (runtime && isAbsolute(runtime)) dirs.push(join(runtime, 'lychee-helper'))
  const cache =
    env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)
      ? env.XDG_CACHE_HOME
      : env.HOME && isAbsolute(env.HOME)
        ? join(env.HOME, '.cache')
        : null
  if (cache) dirs.push(join(cache, 'lychee', 'helper'))
  return dirs
}

// Whether someone other than root and this user could rename or delete what a directory holds, and
// so swap the staged copy for another file after it was checked: pkexec opens the path again once
// the password has been typed. Group write lets every member of a shared group do that, as write for
// others lets everyone, unless the sticky bit limits renames to an entry's owner. Group write on a
// root-owned directory is allowed when the group is 0, which normally holds only root, as
// RootOnlyRunDir allows for the macOS helper.
export function othersCanReplace(stats: { mode: number; uid: number; gid: number }): boolean {
  if ((stats.mode & 0o1000) !== 0) return false
  if ((stats.mode & 0o002) !== 0) return true
  return (stats.mode & 0o020) !== 0 && !(stats.uid === 0 && stats.gid === 0)
}

async function makeDirectoryChain(dir: string, uid: number): Promise<void> {
  // Created one part at a time, never through a link, so no other user can swap a part of the path.
  let path = '/'
  for (const part of ['', ...dir.split('/').filter(Boolean)]) {
    path = join(path, part)
    let stats = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!stats) {
      await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
      stats = await lstat(path)
    }
    if (stats.isSymbolicLink()) throw new Error(`${path} is a symbolic link`)
    if (!stats.isDirectory()) throw new Error(`${path} is not a directory`)
    if (stats.uid !== 0 && stats.uid !== uid) throw new Error(`${path} belongs to another user`)
    if (othersCanReplace(stats)) throw new Error(`${path} is writable by other users`)
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function stageInto(
  dir: string,
  contents: Buffer,
  digest: string,
  helperVersion: string,
  uid: number,
  mounts: Mount[],
  reportedVersion: (binary: string) => Promise<string | null>
): Promise<string> {
  const mount = mountOf(dir, mounts)
  if (mount?.fstype.startsWith('fuse')) throw new Error(`${dir} is on a FUSE mount`)
  if (mount?.options.includes('noexec')) throw new Error(`${dir} is on a noexec mount`)
  await makeDirectoryChain(dir, uid)
  const own = await lstat(dir)
  if (own.uid !== uid) throw new Error(`${dir} belongs to another user`)
  if ((own.mode & 0o777) !== 0o700) await chmod(dir, 0o700)

  const name = `${STAGE_PREFIX}${helperVersion}`
  const target = join(dir, name)
  const temporary = `${target}.tmp`
  await rm(temporary, { force: true })
  // O_EXCL: never write through a link left at the temporary name.
  const file = await open(temporary, 'wx', 0o755)
  try {
    await file.chmod(0o755)
    await file.writeFile(contents)
    await file.sync()
  } finally {
    await file.close()
  }
  await rename(temporary, target)
  for (const other of await readdir(dir)) {
    if (other.startsWith(STAGE_PREFIX) && other !== name) {
      await rm(join(dir, other), { force: true }).catch(() => undefined)
    }
  }

  try {
    const stats = await lstat(target)
    if (!stats.isFile() || stats.uid !== uid || (stats.mode & 0o777) !== 0o755) {
      throw new Error(`${target} is not a 0755 file of this user`)
    }
    if (sha256(await readFile(target)) !== digest) {
      throw new Error(`${target} differs from the bundled helper`)
    }
    const reported = await reportedVersion(target)
    if (reported !== helperVersion) {
      throw new Error(`${target} reports version ${reported ?? 'none'}, not ${helperVersion}`)
    }
  } catch (error) {
    await rm(target, { force: true }).catch(() => undefined)
    throw error
  }
  return target
}

// Copies the helper at `source` where pkexec can open it, named after `helperVersion`, the version
// the copy must report (the helper this Lychee was built with), and returns the copy's path.
export async function stageHelper(
  source: string,
  helperVersion: string,
  env: NodeJS.ProcessEnv,
  reportedVersion: (binary: string) => Promise<string | null>,
  mountinfo: string = readMountinfo()
): Promise<string> {
  if (!VERSION_NAME.test(helperVersion)) {
    throw new Error(`the version ${JSON.stringify(helperVersion)} cannot be part of a file name`)
  }
  const uid = process.getuid?.()
  if (uid === undefined) throw new Error('this system has no user ids')
  const dirs = stagingDirectories(env)
  if (dirs.length === 0) {
    throw new Error('neither XDG_RUNTIME_DIR nor HOME is an absolute path')
  }
  const contents = await readFile(source)
  const digest = sha256(contents)
  const mounts = parseMountinfo(mountinfo)
  const problems: string[] = []
  for (const dir of dirs) {
    try {
      return await stageInto(dir, contents, digest, helperVersion, uid, mounts, reportedVersion)
    } catch (error) {
      problems.push(reason(error))
    }
  }
  throw new Error(problems.join('; '))
}
