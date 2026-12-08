import { listPackage } from '@electron/asar'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Arch } from 'electron-builder'

// Check the actual archive, including entries marked as unpacked. A cross-platform build must
// never ship the host's unused WebRTC native binary (rc.12 shipped a macOS binary on Windows).
export default async function checkTorrentPackage(context) {
  checkFileLists(context.packager.config)
  const resources = context.packager.getResourcesDir(context.appOutDir)
  // listPackage joins entries with the host's separator; compare them with forward slashes.
  const entries = listPackage(join(resources, 'app.asar')).map((entry) =>
    entry.replaceAll('\\', '/')
  )
  checkDevelopmentFiles(entries)
  const unused = entries.filter((entry) =>
    /\/node_modules\/(node-datachannel|webrtc-polyfill)(\/|$)/.test(entry)
  )
  if (unused.length) {
    throw new Error(`Unused WebRTC dependencies in packaged app: ${unused.join(', ')}`)
  }
  checkKoffi(context, resources, entries)
}

// electron-builder.yml lists the app's files under win, mac and linux, with no top-level list
// (see the note above its asarUnpack). The three lists may differ only in their koffi line, so a
// change made to one of them can't go unnoticed until another platform's release build.
const KOFFI_PREBUILD_FILTER =
  /^!node_modules\/koffi\/build\/koffi\/!\([a-z0-9]+_\$\{arch\}\)\/\*\*$/

function checkFileLists(config) {
  if (config.files?.length) {
    throw new Error(
      'electron-builder.yml has a top-level files list as well as the platform ones, which makes' +
        ' electron-builder package the whole project (see the note above its asarUnpack)'
    )
  }
  const [win, ...others] = ['win', 'mac', 'linux'].map((platform) =>
    JSON.stringify(
      [config[platform]?.files ?? []]
        .flat()
        .filter((pattern) => !KOFFI_PREBUILD_FILTER.test(pattern))
    )
  )
  if (others.some((list) => list !== win)) {
    throw new Error(
      "electron-builder.yml's win, mac and linux files lists differ in more than koffi"
    )
  }
}

// Files the app never loads. One of these at the archive's top level means the package was copied
// from the whole project rather than through electron-builder.yml's file list. .env and .npmrc can
// hold secrets.
const DEVELOPMENT_FILES = /^\/(src|e2e|native|dist|\.github|\.vscode|\.env(\..*)?|\.npmrc)(\/|$)/

function checkDevelopmentFiles(entries) {
  const packaged = new Set()
  for (const entry of entries) {
    if (DEVELOPMENT_FILES.test(entry)) packaged.add(entry.split('/')[1])
  }
  if (packaged.size) {
    throw new Error(`Packaged app holds development files: ${[...packaged].join(', ')}`)
  }
}

// koffi pins Lychee's connections to their networks (src/main/network/deviceBinding.ts), so each
// package needs the prebuild for its own OS and architecture, unpacked where Electron loads it
// from. koffi ships a prebuild for every platform; electron-builder.yml keeps only that one.
function checkKoffi(context, resources, entries) {
  const triplet = `${context.electronPlatformName}_${Arch[context.arch]}`
  const prebuild = `node_modules/koffi/build/koffi/${triplet}/koffi.node`
  if (!entries.includes(`/${prebuild}`)) {
    throw new Error(`Packaged app lacks koffi's ${triplet} prebuild (${prebuild})`)
  }
  if (!existsSync(join(resources, 'app.asar.unpacked', prebuild))) {
    throw new Error(`koffi's ${triplet} prebuild is not unpacked next to app.asar (${prebuild})`)
  }

  // Anywhere in the archive, not only in the app's own node_modules: a koffi nested in another
  // package, or a stray earlier build, ships just the same.
  const others = new Set()
  for (const entry of entries) {
    const match = /^(.*\/node_modules\/koffi\/build\/koffi\/([^/]+))(\/|$)/.exec(entry)
    if (match && match[2] !== triplet) others.add(match[1])
  }
  if (others.size) {
    throw new Error(`Packaged app holds koffi prebuilds it can't load: ${[...others].join(', ')}`)
  }
}
