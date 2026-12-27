import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { Arch } from 'electron-builder'
import checkNetdPackage from './check-netd-package.mjs'
import checkTorrentPackage from './check-torrent-package.mjs'

export default async function afterPack(context) {
  await checkTorrentPackage(context)
  await checkNetdPackage(context)
  if (context.electronPlatformName !== 'darwin') return

  const contents = join(context.appOutDir, 'Lychee.app', 'Contents')
  const frameworks = join(contents, 'Frameworks')
  const arch = Arch[context.arch] === 'arm64' ? 'arm64' : 'x86_64'
  execFileSync('bash', ['scripts/get-sparkle.sh', frameworks], { stdio: 'inherit' })
  execFileSync('xcrun', [
    'clang',
    '-arch',
    arch,
    '-mmacosx-version-min=12.0',
    '-dynamiclib',
    '-fobjc-arc',
    '-F',
    frameworks,
    '-framework',
    'Sparkle',
    '-framework',
    'Foundation',
    '-Wl,-rpath,@loader_path',
    'scripts/sparkle.m',
    '-o',
    join(frameworks, 'LycheeUpdates.dylib')
  ])
  execFileSync('plutil', [
    '-replace',
    'SUFeedURL',
    '-string',
    `https://cdn.tame.gg/lychee/${arch}/appcast.xml`,
    join(contents, 'Info.plist')
  ])
}
