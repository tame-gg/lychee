import type { HelperExit } from './elevate'

export const MAC_HELPER_DIR = '/Library/PrivilegedHelperTools'
export const MAC_HELPER = `${MAC_HELPER_DIR}/gg.tame.lychee.netd`
export const MAC_CONTROL_DIR = '/var/run/lychee-netd'
export const MAC_CONTROL = `${MAC_CONTROL_DIR}/netd.sock`
export const MAC_LOCK = '/var/run/lychee-netd.lock'
export const MAC_SUDOERS = '/etc/sudoers.d/lychee-netd'
export const MAC_LAUNCH_ARGS = ['serve', '--control', MAC_CONTROL] as const
export const MAC_PROMPT = 'Lychee needs an administrator password to combine your connections.'

const SUDOERS_USER = /^[A-Za-z0-9._-]+$/
// In the user column sudoers reads ALL, and any name in alias form, as more than one account.
const SUDOERS_ALIAS = /^[A-Z][A-Z0-9_]*$/
const HELPER_TEMP = `${MAC_HELPER}.tmp`
// sudo skips files in /etc/sudoers.d whose names contain a '.', so neither temporary file is ever
// read as a rule, and both sit in a directory only root can write.
const SUDOERS_TEMP = `${MAC_SUDOERS}.tmp`
const SUDOERS_CHECK = `${MAC_SUDOERS}.check`

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function macAdminAppleScript(shell: string): string {
  return `do shell script ${appleScriptString(shell)} with administrator privileges with prompt ${appleScriptString(MAC_PROMPT)}`
}

const OSASCRIPT_ERROR = /execution error:\s*([\s\S]*?)\s*\((-?\d+)\)$/

export function osascriptOutcome(
  exit: HelperExit,
  stderr: string
): { exit: HelperExit; stderr: string } {
  if (exit.code !== 1) return { exit, stderr }
  const match = OSASCRIPT_ERROR.exec(stderr.trim())
  if (!match) return { exit, stderr }
  return { exit: { code: Number(match[2]), signal: null }, stderr: match[1] }
}

export function macSudoersContent(user: string): string {
  if (!SUDOERS_USER.test(user)) {
    throw new Error(`sudoers user ${JSON.stringify(user)} is not a simple account name`)
  }
  if (SUDOERS_ALIAS.test(user)) {
    throw new Error(`sudoers would read the user ${JSON.stringify(user)} as ALL or an alias`)
  }
  return (
    `# Written by Lychee: ${user} may start the network helper without a password.\n` +
    `${user} ALL=(root) NOPASSWD: ${MAC_HELPER} ${MAC_LAUNCH_ARGS.join(' ')}\n`
  )
}

export function macRootOnlyDirectoryLine(dir: string): string {
  const path = shellQuote(dir)
  return (
    `[ ! -L ${path} ] && [ -d ${path} ] && [ "$(/usr/bin/stat -f %u ${path})" = 0 ] && ` +
    `[ $((0$(/usr/bin/stat -f %Lp ${path}) & 022)) -eq 0 ] || ` +
    `{ echo ${shellQuote(`${dir} is not a directory that only root can change`)} >&2; exit 1; }`
  )
}

export function macRootOwnedCopyLines(bundled: string): string[] {
  const temp = shellQuote(HELPER_TEMP)
  return [
    `/bin/cp -X ${shellQuote(bundled)} ${temp}`,
    // cp copies com.apple.quarantine even with -X, and a quarantined helper would not run.
    `if /usr/bin/xattr -p com.apple.quarantine ${temp} >/dev/null 2>&1; then ` +
      `/usr/bin/xattr -d com.apple.quarantine ${temp}; fi`,
    `/usr/sbin/chown root:wheel ${temp}`,
    `/bin/chmod 755 ${temp}`,
    `/bin/mv -f ${temp} ${shellQuote(MAC_HELPER)}`
  ]
}

function printSudoersLine(user: string, target: string): string {
  const lines = macSudoersContent(user).split('\n').slice(0, -1)
  return `/usr/bin/printf '%s\\n' ${lines.map(shellQuote).join(' ')} > ${shellQuote(target)}`
}

function removeRuleAndFail(message: string): string {
  return `{ /bin/rm -f ${shellQuote(MAC_SUDOERS)}; echo ${shellQuote(message)} >&2; exit 1; }`
}

export function macSetupShellScript(options: { user: string; bundled: string }): string {
  const temporary = [HELPER_TEMP, SUDOERS_TEMP, SUDOERS_CHECK].join(' ')
  // The rule is unreadable to the user Lychee runs as, so it is read back and compared here.
  return [
    'set -e',
    `trap ${shellQuote(`/bin/rm -f ${temporary}`)} EXIT`,
    macRootOnlyDirectoryLine('/Library'),
    `/bin/mkdir -p -m 755 ${shellQuote(MAC_HELPER_DIR)}`,
    macRootOnlyDirectoryLine(MAC_HELPER_DIR),
    ...macRootOwnedCopyLines(options.bundled),
    'umask 077',
    printSudoersLine(options.user, SUDOERS_TEMP),
    `/usr/sbin/visudo -cf ${shellQuote(SUDOERS_TEMP)}`,
    `/usr/sbin/chown root:wheel ${shellQuote(SUDOERS_TEMP)}`,
    `/bin/chmod 0440 ${shellQuote(SUDOERS_TEMP)}`,
    `/bin/mv -f ${shellQuote(SUDOERS_TEMP)} ${shellQuote(MAC_SUDOERS)}`,
    printSudoersLine(options.user, SUDOERS_CHECK),
    `/usr/bin/cmp -s ${shellQuote(MAC_SUDOERS)} ${shellQuote(SUDOERS_CHECK)} || ` +
      removeRuleAndFail(`${MAC_SUDOERS} does not hold the expected rule`),
    `[ "$(/usr/bin/stat -f %u:%g:%Lp ${shellQuote(MAC_SUDOERS)})" = 0:0:440 ] || ` +
      removeRuleAndFail(`${MAC_SUDOERS} is not owned by root:wheel with mode 0440`)
  ].join('\n')
}

export function macRemoveShellScript(): string {
  return [
    'set -e',
    // The rule first, so a later failure never leaves a password-free rule behind.
    `/bin/rm -f ${[MAC_SUDOERS, MAC_HELPER, MAC_LOCK].map(shellQuote).join(' ')}`,
    `/bin/rm -rf ${shellQuote(MAC_CONTROL_DIR)}`
  ].join('\n')
}
