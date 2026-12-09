import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The Go release that builds lychee-netd is go.mod's `toolchain goX.Y.Z` line. With Go's default
// GOTOOLCHAIN=auto that line is only a minimum: any newer Go on PATH builds the helper itself, so two
// machines could ship different binaries from the same source. Every go command that makes or
// describes the shipped helper (build-netd.mjs and netd-notices.mjs) therefore runs with GOTOOLCHAIN
// set to exactly that release, whatever the environment says. Go then runs that release: the go on
// PATH if it is that release, else a binary named after it on PATH, else a copy it downloads once
// through the module proxy, checked against the checksum database, into the module cache.

const GO_MOD = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'netd', 'go.mod')

const TOOLCHAIN_LINE = /^toolchain[ \t]+(go\d+\.\d+\.\d+)[ \t]*(?:\/\/.*)?$/m

// The pinned release, such as go1.27.2. Throws if go.mod names none, or names no exact release.
export function pinnedToolchain(goMod = readFileSync(GO_MOD, 'utf8')) {
  const match = TOOLCHAIN_LINE.exec(goMod)
  if (!match) {
    throw new Error(
      'native/netd/go.mod has no "toolchain goX.Y.Z" line, so the Go release that builds lychee-netd is not pinned'
    )
  }
  return match[1]
}

// The environment of a go command for the shipped helper: no cgo, the given variables, and the
// pinned release.
export function goEnv(extra = {}, env = process.env) {
  return { ...env, CGO_ENABLED: '0', ...extra, GOTOOLCHAIN: pinnedToolchain() }
}
