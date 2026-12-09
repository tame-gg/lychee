import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Arch } from 'electron-builder'
import { HELPER_MANIFEST } from './before-pack.mjs'
import { WINTUN_DLL_SHA256 } from './fetch-wintun.mjs'
import { STDLIB_HEADING, noticeHeadings, noticeModules } from './netd-notices.mjs'
import { netdBinaryName, netdTarget } from './netd-target.mjs'
import { NETD_VERSION_PATTERN } from './netd-version.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// The main process's bundle inside app.asar (package.json's main), where electron.vite.config.ts
// builds in the helper version Lychee requires.
const MAIN_BUNDLE = join('out', 'main', 'index.js')

// app.asar is written by the @electron/asar that app-builder-lib pins, which Lychee does not
// depend on directly. Load that same copy through electron-builder, so reading the archive does
// not rely on npm hoisting it to the top of node_modules.
const appBuilderLib = createRequire(
  createRequire(import.meta.url).resolve('electron-builder')
).resolve('app-builder-lib')
const { extractFile } = createRequire(appBuilderLib)('@electron/asar')

const ELF_MACHINE = { x64: 0x3e, arm64: 0xb7 }
const MACHO_CPUTYPE = { x64: 0x01000007, arm64: 0x0100000c }
const PE_MACHINE = { x64: 0x8664, arm64: 0xaa64 }
// IMAGE_SUBSYSTEM_WINDOWS_GUI and IMAGE_SUBSYSTEM_WINDOWS_CUI.
export const PE_SUBSYSTEM = { gui: 2, console: 3 }
const NOTICES = 'THIRD-PARTY-NOTICES-netd.md'

export default async function checkNetdPackage(context) {
  const platform = context.electronPlatformName
  const arch = Arch[context.arch]
  const target = netdTarget(platform, arch)
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
  const helperDir = join(resourcesDir, 'helper')
  if (!existsSync(helperDir)) throw new Error(`Packaged app has no ${helperDir}`)
  const entries = readdirSync(helperDir)
  const binary = join(helperDir, netdBinaryName(platform))
  const notices = checkLicenses(resourcesDir, helperDir)
  const manifest = readHelperManifest(resourcesDir, target)

  if (target === 'win-arm64') {
    if (existsSync(binary)) throw new Error(`${binary} must not ship on Windows arm64 yet`)
    if (!entries.includes('UNSUPPORTED'))
      throw new Error(`${helperDir} lacks the UNSUPPORTED marker`)
    if (manifest.sha256 !== null || manifest.helperVersion !== null) {
      throw new Error(
        `${HELPER_MANIFEST} records a helper hash or version, but Windows arm64 ships no helper`
      )
    }
    return
  }

  if (!existsSync(binary)) throw new Error(`Packaged app lacks the network helper ${binary}`)
  const mode = statSync(binary).mode
  if (platform !== 'win32' && (mode & 0o111) !== 0o111) {
    throw new Error(`${binary} is not executable by everyone (mode ${(mode & 0o777).toString(8)})`)
  }
  checkHeader(binary, platform, arch)
  checkGoBuild(binary, platform, arch, notices)
  checkHelperVersion(binary, manifest.helperVersion, runnableHere(platform, arch))
  checkMainBundle(readAppFile(resourcesDir, MAIN_BUNDLE), manifest.helperVersion)
  if (target === 'win-x64') {
    checkWintun(helperDir)
    checkHelperHash(binary, manifest)
  }
}

// Every package, Windows arm64 included, ships net-merge's license and the helper's third-party
// notices. Returns the notices' path and the modules they cover.
function checkLicenses(resourcesDir, helperDir) {
  const license = join(resourcesDir, 'licenses', 'net-merge-LICENSE.txt')
  const reference = join(root, 'native', 'netd', 'LICENSE-net-merge')
  if (!existsSync(license)) throw new Error(`${license} is missing`)
  if (!readFileSync(license).equals(readFileSync(reference))) {
    throw new Error(`${license} does not match ${reference}`)
  }
  const path = join(helperDir, NOTICES)
  if (!existsSync(path)) throw new Error(`${path} is missing`)
  const text = readFileSync(path, 'utf8')
  if (!noticeHeadings(text).includes(STDLIB_HEADING)) {
    throw new Error(`${path} has no "${STDLIB_HEADING}" section`)
  }
  return { path, modules: noticeModules(text) }
}

// Reads a file of the app from this package's app.asar (or app/ folder, if asar is off).
function readAppFile(resourcesDir, path) {
  const asar = join(resourcesDir, 'app.asar')
  try {
    return existsSync(asar)
      ? extractFile(asar, path)
      : readFileSync(join(resourcesDir, 'app', path))
  } catch (error) {
    throw new Error(`Packaged app lacks ${path}: ${error.message}`)
  }
}

// Reads the helper manifest that before-pack.mjs wrote into this package's app and checks it
// describes this target.
function readHelperManifest(resourcesDir, target) {
  const manifest = JSON.parse(readAppFile(resourcesDir, HELPER_MANIFEST).toString('utf8'))
  if (manifest.target !== target) {
    throw new Error(`Packaged ${HELPER_MANIFEST} is for ${manifest.target}, expected ${target}`)
  }
  if (
    target !== 'win-arm64' &&
    !(
      typeof manifest.helperVersion === 'string' &&
      NETD_VERSION_PATTERN.test(manifest.helperVersion)
    )
  ) {
    throw new Error(
      `Packaged ${HELPER_MANIFEST} has helper version ${manifest.helperVersion}, not netd-<12 hex digits>`
    )
  }
  const wintun = target === 'win-x64' ? WINTUN_DLL_SHA256.amd64 : null
  if (manifest.wintunSha256 !== wintun) {
    throw new Error(
      `Packaged ${HELPER_MANIFEST} has Wintun hash ${manifest.wintunSha256}, expected ${wintun}`
    )
  }
  return manifest
}

// The Windows helper install requires its Program Files copy to match the hash in app.asar, so
// that hash must be the shipped exe's. With a certificate configured, electron-builder signs the
// exe while copying it, after beforePack hashed it, and every install would then refuse the
// helper. A signed helper needs an Authenticode check in the install instead, which is not built
// yet, so a signed exe fails the package here rather than shipping a helper that cannot install.
export function checkHelperHash(binary, manifest) {
  const image = readFileSync(binary)
  if (readPeHeader(image, binary).security.size !== 0) {
    throw new Error(
      `${binary} is Authenticode-signed, but ${HELPER_MANIFEST} holds the hash of the exe before ` +
        'signing, so the helper install would refuse it. Signed helpers need the Authenticode ' +
        'check in the install, which is not built yet; build the Windows package unsigned.'
    )
  }
  const digest = createHash('sha256').update(image).digest('hex')
  if (digest !== manifest.sha256) {
    throw new Error(
      `${binary} SHA-256 ${digest} does not match ${manifest.sha256} in the packaged ${HELPER_MANIFEST}`
    )
  }
}

function checkWintun(helperDir) {
  const dll = join(helperDir, 'wintun.dll')
  const license = join(helperDir, 'wintun-LICENSE.txt')
  if (!existsSync(dll)) throw new Error(`${dll} is missing`)
  if (!existsSync(license)) throw new Error(`${license} is missing`)
  const digest = createHash('sha256').update(readFileSync(dll)).digest('hex')
  if (digest !== WINTUN_DLL_SHA256.amd64) {
    throw new Error(
      `${dll} SHA-256 ${digest} does not match the pinned Wintun amd64 hash ${WINTUN_DLL_SHA256.amd64}`
    )
  }
  const reference = join(root, 'build', 'licenses', 'wintun-LICENSE.txt')
  if (!readFileSync(license).equals(readFileSync(reference))) {
    throw new Error(`${license} does not match ${reference}`)
  }
}

function checkHeader(binary, platform, arch) {
  const header = Buffer.alloc(64)
  const fd = openSync(binary)
  try {
    readSync(fd, header, 0, 64, 0)
  } finally {
    closeSync(fd)
  }
  if (platform === 'linux') {
    if (header.readUInt32BE(0) !== 0x7f454c46) throw new Error(`${binary} is not an ELF binary`)
    const machine = header.readUInt16LE(18)
    if (machine !== ELF_MACHINE[arch]) {
      throw new Error(`${binary} is ELF machine 0x${machine.toString(16)}, expected ${arch}`)
    }
    return
  }
  if (platform === 'darwin' || platform === 'mas') {
    const magic = header.readUInt32LE(0)
    if (magic !== 0xfeedfacf) throw new Error(`${binary} is not a 64-bit Mach-O binary`)
    const cputype = header.readUInt32LE(4)
    if (cputype !== MACHO_CPUTYPE[arch]) {
      throw new Error(`${binary} is Mach-O cputype 0x${cputype.toString(16)}, expected ${arch}`)
    }
    return
  }
  if (platform === 'win32') {
    const pe = readPeHeader(readFileSync(binary), binary)
    if (pe.machine !== PE_MACHINE[arch]) {
      throw new Error(`${binary} is PE machine 0x${pe.machine.toString(16)}, expected ${arch}`)
    }
    // A console helper started by the scheduled task opens a console window, and closing it
    // stops merging; build-netd.mjs links the helper with -H windowsgui. go version -m cannot show
    // that, because -trimpath keeps -ldflags out of the build info, so the header is checked.
    if (pe.subsystem !== PE_SUBSYSTEM.gui) {
      throw new Error(
        `${binary} is PE subsystem ${pe.subsystem}, expected ${PE_SUBSYSTEM.gui} (Windows GUI)`
      )
    }
  }
}

// Reads the PE header fields this check uses from the start of a Windows image: the COFF
// machine, the optional header's subsystem, and the security data directory (directory 4), which
// holds the Authenticode signature and is empty in an unsigned image.
export function readPeHeader(image, name = 'image') {
  const fail = (reason) => new Error(`${name} ${reason}`)
  if (image.length < 64 || image.readUInt16LE(0) !== 0x5a4d) throw fail('is not a PE binary')
  const peOffset = image.readUInt32LE(60)
  if (peOffset + 24 > image.length || image.readUInt32LE(peOffset) !== 0x00004550) {
    throw fail('has no PE signature')
  }
  const machine = image.readUInt16LE(peOffset + 4)
  const optionalSize = image.readUInt16LE(peOffset + 20)
  const optional = peOffset + 24
  const optionalEnd = optional + optionalSize
  if (optionalSize < 70 || optionalEnd > image.length) throw fail('has a truncated optional header')
  const magic = image.readUInt16LE(optional)
  // PE32+ (64-bit) images put the data directories at offset 112 of the optional header, PE32
  // images at 96. NumberOfRvaAndSizes comes just before them.
  const directories = magic === 0x20b ? optional + 112 : magic === 0x10b ? optional + 96 : -1
  if (directories < 0) throw fail(`has unknown optional header magic 0x${magic.toString(16)}`)
  const subsystem = image.readUInt16LE(optional + 68)
  const security = { offset: 0, size: 0 }
  if (directories + 40 <= optionalEnd && image.readUInt32LE(directories - 4) > 4) {
    security.offset = image.readUInt32LE(directories + 32)
    security.size = image.readUInt32LE(directories + 36)
  }
  return { machine, subsystem, security }
}

function checkGoBuild(binary, platform, arch, notices) {
  let info
  try {
    info = execFileSync('go', ['version', '-m', binary], { encoding: 'utf8' })
  } catch (error) {
    throw new Error(`go version -m ${binary} failed: ${error.message}`)
  }
  if (!/^\s*build\s+CGO_ENABLED=0$/m.test(info)) throw new Error(`${binary} was built with cgo`)
  const goos = /^\s*build\s+GOOS=(\S+)$/m.exec(info)?.[1]
  const goarch = /^\s*build\s+GOARCH=(\S+)$/m.exec(info)?.[1]
  const wantOs = platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : 'darwin'
  const wantArch = arch === 'arm64' ? 'arm64' : 'amd64'
  if (goos !== wantOs || goarch !== wantArch) {
    throw new Error(`${binary} was built for ${goos}/${goarch}, expected ${wantOs}/${wantArch}`)
  }
  if (/fyne\.io\/systray/.test(info)) throw new Error(`${binary} links fyne.io/systray`)
  // Every module the helper links, and every replacement, needs its license in the notices.
  const missing = []
  for (const [, path, moduleVersion] of info.matchAll(/^\s*(?:dep|=>)\s+(\S+)\s+(\S+)/gm)) {
    if (!notices.modules.has(`${path} ${moduleVersion}`)) missing.push(`${path} ${moduleVersion}`)
  }
  if (missing.length) {
    throw new Error(
      `${notices.path} has no section for ${missing.join(', ')}, linked into ${binary}`
    )
  }
}

function runnableHere(platform, arch) {
  const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64'
  return (
    (platform === 'win32' ? 'win32' : platform === 'linux' ? 'linux' : 'darwin') ===
      process.platform && arch === hostArch
  )
}

// Lychee runs only a helper of the version it was built with, so a helper and an app built from
// different helper sources must not ship together: the packaged helper must carry the version in
// the manifest, which is the one build-netd.mjs stamped at beforePack. A helper this machine can
// run reports it; one built for another OS or architecture is searched for it, since
// -X main.version puts the string among the binary's bytes.
export function checkHelperVersion(binary, helperVersion, runnable) {
  if (runnable) {
    const stdout = execFileSync(binary, ['version'], { encoding: 'utf8', timeout: 10000 })
    const built = /lychee-netd\s+(\S+)/.exec(stdout)?.[1]
    if (built !== helperVersion) {
      throw new Error(
        `${binary} reports version ${built}, but ${HELPER_MANIFEST} records ${helperVersion}`
      )
    }
    return
  }
  if (!readFileSync(binary).includes(Buffer.from(helperVersion))) {
    throw new Error(`${binary} does not carry version ${helperVersion}`)
  }
}

// The app's half of the same check: electron.vite.config.ts builds the helper version Lychee
// requires into the main bundle, which is built before beforePack, so it must be the version of
// the helper the package ships.
export function checkMainBundle(bundle, helperVersion) {
  if (!bundle.includes(Buffer.from(helperVersion))) {
    const found = [...new Set(bundle.toString('latin1').match(/netd-[0-9a-f]{12}/g) ?? [])]
    throw new Error(
      `${MAIN_BUNDLE} requires network helper ${found.join(', ') || 'of no version'}, but the ` +
        `package ships ${helperVersion}; build the app and the helper from the same tree`
    )
  }
}
