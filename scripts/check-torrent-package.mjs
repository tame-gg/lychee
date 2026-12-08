import { listPackage } from '@electron/asar'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Arch } from 'electron-builder'

// Check the actual archive, including entries marked as unpacked. A cross-platform build must
// never ship the host's unused WebRTC native binary (rc.12 shipped a macOS binary on Windows).
export default async function checkTorrentPackage(context) {
  const resources = context.packager.getResourcesDir(context.appOutDir)
  // listPackage joins entries with the host's separator; compare them with forward slashes.
  const entries = listPackage(join(resources, 'app.asar')).map((entry) =>
    entry.replaceAll('\\', '/')
  )
  const unused = entries.filter((entry) =>
    /\/node_modules\/(node-datachannel|webrtc-polyfill)(\/|$)/.test(entry)
  )
  if (unused.length) {
    throw new Error(`Unused WebRTC dependencies in packaged app: ${unused.join(', ')}`)
  }
  checkKoffi(context, resources, entries)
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

  const others = new Set()
  for (const entry of entries) {
    const packaged = /^\/node_modules\/koffi\/build\/koffi\/([^/]+)(\/|$)/.exec(entry)?.[1]
    if (packaged && packaged !== triplet) others.add(packaged)
  }
  if (others.size) {
    throw new Error(`Packaged app holds koffi prebuilds it can't load: ${[...others].join(', ')}`)
  }
}
