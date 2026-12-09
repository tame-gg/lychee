import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

/** The helper version scripts/netd-version.mjs computes from this tree's helper source: what
 * build-netd.mjs stamps into the helper and what the app built from this tree requires.
 * Playwright loads test files as CommonJS, which cannot import that ES module, so it runs as a
 * script. */
export const HELPER_VERSION: string = execFileSync(
  process.execPath,
  [join(__dirname, '..', '..', 'scripts', 'netd-version.mjs')],
  { encoding: 'utf8' }
).trim()
