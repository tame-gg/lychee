export const TAILSCALE_EXIT_NODE_MESSAGE =
  "Tailscale is using an exit node, so this computer's traffic already leaves through that node. Combining uses the same routes and would fight Tailscale for them. Turn the exit node off in Tailscale, then switch combining on again."

/** The launch failure when the helper's lock is held by Lychee's own helper from the last session,
 * which is still shutting down. The controller leaves combining switched on for it. */
export const SELF_CONFLICT_MESSAGE =
  'the network helper from the last Lychee session is still stopping'
