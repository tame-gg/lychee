import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Arch } from 'electron-builder'
import { WINTUN_DLL_SHA256 } from './fetch-wintun.mjs'
import { netdBinaryName, netdTarget } from './netd-target.mjs'
import { netdVersion } from './netd-version.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// The helper manifest's path inside the app directory, and so inside app.asar.
export const HELPER_MANIFEST = join('out', 'main', 'netd-helper.json')

export default async function beforePack(context) {
  const target = netdTarget(context.electronPlatformName, Arch[context.arch])
  execFileSync('node', [join(root, 'scripts', 'build-netd.mjs'), '--target', target], {
    cwd: root,
    stdio: 'inherit'
  })
  writeHelperManifest(target, netdBinaryName(context.electronPlatformName))
}

// Records the helper this package ships, its version and its SHA-256, in out/main/netd-helper.json.
// beforePack runs before electron-builder copies the app files, so the file lands in this arch's
// app.asar, where the Windows helper install reads the hashes it requires of its Program Files
// copy. In today's unsigned per-user installs app.asar is as writable as the helper, so the hash is
// an integrity check, not a security boundary. The version is the one build-netd.mjs just stamped
// into the helper; check-netd-package.mjs requires the packaged helper and the app's main bundle
// to carry the same one.
//
// The hash is of the helper as built. With a certificate configured, electron-builder re-signs a
// Windows exe while copying it, and osx-sign signs the macOS helper after afterPack, so the value
// describes the shipped file only in an unsigned build. check-netd-package.mjs compares the two
// for the Windows helper, and refuses a signed one. Windows arm64 ships no helper, so its version
// and hash are null.
function writeHelperManifest(target, binaryName) {
  const binary = join(root, 'build', 'netd', target, binaryName)
  const manifest = {
    target,
    helperVersion: target === 'win-arm64' ? null : netdVersion(),
    sha256:
      target === 'win-arm64'
        ? null
        : createHash('sha256').update(readFileSync(binary)).digest('hex'),
    wintunSha256: target === 'win-x64' ? WINTUN_DLL_SHA256.amd64 : null
  }
  const out = join(root, HELPER_MANIFEST)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`before-pack: wrote ${HELPER_MANIFEST} for ${target}`)
}
