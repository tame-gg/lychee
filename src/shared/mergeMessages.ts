export const TAILSCALE_EXIT_NODE_MESSAGE =
  "Tailscale is using an exit node, so this computer's traffic already leaves through that node. Combining uses the same routes and would fight Tailscale for them. Turn the exit node off in Tailscale, then switch combining on again."

/** The launch failure when the helper's lock is held by Lychee's own helper from the last session,
 * which is still shutting down. The controller leaves combining switched on for it. */
export const SELF_CONFLICT_MESSAGE =
  'the network helper from the last Lychee session is still stopping'

/** The launch failure when the helper's lock is held by Lychee's helper for another account on
 * this computer: its control socket belongs to that account. The controller switches combining
 * off for it, since only that account's Lychee can stop it. */
export const OTHER_USER_MESSAGE =
  'Lychee is already combining connections for another user on this computer'

/** The message for a network helper that reports version `found` to a Lychee built with the
 * helper of version `needed`: `netd-` and 12 hex digits of a hash of the helper's source
 * (scripts/netd-version.mjs). Lychee runs no helper of another version, whatever `found` is.
 * `copy` names the copy checked before any start: the installed one, or the one Lychee carries. */
export function helperOutOfDateMessage(
  found: string,
  needed: string,
  copy?: 'installed' | 'bundled'
): string {
  return `the ${copy ? `${copy} ` : ''}network helper is version ${found}; this Lychee needs ${needed}`
}
