// Values electron.vite.config.ts builds into the main process.

/** The version of the network helper this Lychee was built with, `netd-<12 hex digits>`
 * (scripts/netd-version.mjs). Lychee runs no helper that reports another. */
declare const __NETD_VERSION__: string
