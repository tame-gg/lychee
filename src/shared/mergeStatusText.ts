import {
  OTHER_USER_MESSAGE,
  SELF_CONFLICT_MESSAGE,
  TAILSCALE_EXIT_NODE_MESSAGE
} from './mergeMessages'
import type { MergeState, MergeStatus } from './types'

// What each combining status is called and what the user can do about it, for the Network page,
// the sidebar and the tray alike, so one status reads the same everywhere.

/** How a status reads: `active` merging, `idle` nothing to do, `busy` on its way, `attention`
 * something only the user can sort out, `error` it went wrong. */
export type MergeTone = 'active' | 'idle' | 'busy' | 'attention' | 'error'

export interface MergeStatusText {
  /** The status word beside the switch, in the sidebar dot's tooltip and in the tray menu. */
  label: string
  tone: MergeTone
  /** What to do about it, when there is something to do. */
  hint: string | null
}

export interface MergeStatusView extends MergeStatusText {
  /** What the controller reported, shown under the hint in smaller text. Null when it says no
   * more than the label or the hint. */
  detail: string | null
}

export const MERGE_STATUS_TEXT: Readonly<Record<MergeStatus, MergeStatusText>> = {
  off: { label: 'Off', tone: 'idle', hint: null },
  starting: { label: 'Starting…', tone: 'busy', hint: null },
  on: { label: 'Merging', tone: 'active', hint: null },
  paused_auto: {
    label: 'Paused: one connection',
    tone: 'idle',
    hint: 'Only one connection works right now. Combining picks up again once two do.'
  },
  error: { label: 'Error', tone: 'error', hint: null },
  reconnecting: { label: 'Reconnecting…', tone: 'busy', hint: null },
  stopped: {
    label: 'Helper stopped',
    tone: 'error',
    hint: 'Use Restart helper to start it again.'
  },
  needs_permission: {
    label: 'Needs permission',
    tone: 'attention',
    hint: 'Combining connections needs an administrator’s approval. Switch Combine connections on to be asked again.'
  },
  needs_admin: { label: 'Needs an administrator account', tone: 'attention', hint: null },
  not_installed: {
    label: 'Helper not installed',
    tone: 'attention',
    hint: 'The network helper that combines connections isn’t set up on this computer.'
  },
  out_of_date: {
    label: 'Helper out of date',
    tone: 'attention',
    hint: 'Update Lychee, or reinstall it, to get a network helper that matches.'
  },
  unsupported: {
    label: 'Unsupported here',
    tone: 'attention',
    hint: 'This computer can’t combine connections system-wide.'
  },
  another_tool: {
    label: 'Another connection-merging tool is running',
    tone: 'attention',
    hint: 'Quit or uninstall the other tool, then switch combining on again.'
  },
  exit_node: {
    label: 'Tailscale exit node',
    tone: 'attention',
    hint: TAILSCALE_EXIT_NODE_MESSAGE
  },
  unavailable: { label: 'Helper unavailable', tone: 'error', hint: null }
}

/** 'on' while fewer than two connections can carry traffic: merging, but over one of them. */
export const ONE_CONNECTION_TEXT: MergeStatusText = {
  label: 'Merging: one connection',
  tone: 'active',
  hint: 'Only one connection works right now; traffic spreads out once a second one is online.'
}

/** 'another_tool' when the other tool is Lychee's own helper from the last session, still
 * stopping. The controller leaves the switch on for it, so starting again is all it takes. */
export const LAST_HELPER_TEXT: MergeStatusText = {
  label: 'Last helper still stopping',
  tone: 'attention',
  hint: 'Lychee’s network helper from the last session is still stopping. Use Restart helper in a few seconds to try again.'
}

/** 'another_tool' when the other tool is Lychee's helper for another account on this computer.
 * Only one account can combine at a time, and the controller switches combining off for it. */
export const OTHER_USER_TEXT: MergeStatusText = {
  label: 'In use by another user',
  tone: 'attention',
  hint: 'Lychee is already combining connections for another user on this computer, and only one account can at a time. Switch combining on again once they have stopped.'
}

// On a Mac the setup step installs the helper, and the page has a button for it.
const MAC_SETUP_HINTS: Partial<Record<MergeStatus, string>> = {
  not_installed:
    'The network helper that combines connections isn’t set up on this Mac. Use Set up network helper to install it; that asks for an administrator password once.',
  out_of_date:
    'The network helper on this Mac is from another version of Lychee. Use Update network helper to replace it; that asks for an administrator password once.'
}

const STARTING_PROMPT_HINT = 'Your computer may ask for an administrator’s password.'

// The Restart helper button is offered only while combining is switched on. With it off, the
// switch is what starts the helper again.
const SWITCHED_OFF_HINTS = new Map<MergeStatusText, string>([
  [MERGE_STATUS_TEXT.stopped, 'Switch Combine connections on to start it again.'],
  [
    LAST_HELPER_TEXT,
    'Lychee’s network helper from the last session is still stopping. Switch Combine connections on in a few seconds to try again.'
  ]
])

// The controller's STOPPED_MESSAGE, on its own or followed by why the helper ended. The label
// already says that it stopped, so only the reason is worth repeating.
const STOPPED_PREFIX = /^Helper stopped unexpectedly(?::\s*|$)/i

export type MergeStatusFacts = Pick<MergeState, 'status' | 'message'> &
  Partial<Pick<MergeState, 'helper' | 'autopause' | 'totals' | 'adapters' | 'settings'>>

/** The helper is merging but fewer than two connections work: it said so itself (`held`), or the
 * count of usable connections is below two. Not while a connection is still being checked, since
 * the count may still rise. */
function onOneConnection(state: MergeStatusFacts): boolean {
  if (state.status !== 'on') return false
  const checking = (state.adapters ?? []).some(
    (adapter) =>
      adapter.present &&
      !adapter.excluded &&
      adapter.state !== 'up' &&
      adapter.state6 !== 'up' &&
      (adapter.state === 'checking' || adapter.state6 === 'checking')
  )
  if (checking) return false
  return state.autopause?.status === 'held' || (state.totals?.adapters_usable ?? 2) < 2
}

/** The launch failed because Lychee's own helper from the last session still holds its lock: no
 * other tool is involved, and starting again in a moment works. */
export function lastHelperStopping(state: Pick<MergeState, 'status' | 'message'>): boolean {
  return state.status === 'another_tool' && state.message === SELF_CONFLICT_MESSAGE
}

/** The launch failed because Lychee's helper for another account holds the lock. */
export function otherUserCombining(state: Pick<MergeState, 'status' | 'message'>): boolean {
  return state.status === 'another_tool' && state.message === OTHER_USER_MESSAGE
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function same(a: string, b: string | null): boolean {
  return b !== null && a.toLowerCase() === b.toLowerCase()
}

/** Every status word in one place, with what to do about it and what the controller said.
 * `platform` is the OS Lychee runs on, which decides what a missing or old helper's hint
 * points to. */
export function mergeStatusView(state: MergeStatusFacts, platform?: string): MergeStatusView {
  const entry = onOneConnection(state)
    ? ONE_CONNECTION_TEXT
    : lastHelperStopping(state)
      ? LAST_HELPER_TEXT
      : otherUserCombining(state)
        ? OTHER_USER_TEXT
        : (MERGE_STATUS_TEXT[state.status] ?? MERGE_STATUS_TEXT.unavailable)
  const message = state.message?.trim() || null
  if (state.status === 'error') {
    return { ...entry, label: message ? `Error: ${message}` : 'Error', hint: null, detail: null }
  }
  // Before a helper has answered, starting one may be waiting on the OS's administrator prompt.
  if (state.status === 'starting' && !state.helper) {
    return { ...entry, hint: STARTING_PROMPT_HINT, detail: null }
  }
  const hint =
    (platform === 'darwin' && MAC_SETUP_HINTS[state.status]) ||
    (state.settings?.enabled === false && SWITCHED_OFF_HINTS.get(entry)) ||
    entry.hint
  // The hint already says what the controller reported.
  if (entry === LAST_HELPER_TEXT || entry === OTHER_USER_TEXT)
    return { ...entry, hint, detail: null }
  const reported = message?.replace(STOPPED_PREFIX, '').trim() || null
  // With no remedy of its own, the status's hint is what the controller reported.
  if (!hint) return { ...entry, hint: reported && sentence(reported), detail: null }
  const detail =
    reported && !same(reported, entry.label) && !same(reported, hint) ? sentence(reported) : null
  return { ...entry, hint, detail }
}

/** The tray's line for the combining state: the same word the Network page shows. */
export function mergeStatusLabel(state: MergeStatusFacts): string {
  return mergeStatusView(state).label
}
