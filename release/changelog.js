/*
 * What's new in each version: the top of its GitHub Release's notes (scripts/release-notes.mjs).
 * A version tag with no entry here doesn't build (.github/workflows/release.yml), so add the
 * entry in the same PR as the version bump, newest first.
 *
 * `kind` is one of new, faster, improved or fixed; `text` may wrap `code` in backticks.
 * A release after v0.1.3 that changes the network helper replaces it (the helper's version is a
 * hash of its source, scripts/netd-version.mjs, and Lychee runs only its own), so its release notes
 * end with a line on when combining may ask for an administrator password (NETD_RELEASE_NOTE in
 * scripts/release-notes.mjs, which compares the helper with that of the previous release that is
 * not a pre-release and of the pre-releases since). An entry need not say it again. v0.1.3's
 * helper carries Lychee's version instead, which is why its entry says that every update asks, and
 * the release after it always gets that line. Entries of published releases stay as they shipped.
 */
;(function (root) {
  'use strict'

  root.LycheeChangelog = [
    {
      version: 'v0.1.4',
      items: [
        {
          kind: 'new',
          title: 'Combine connections on Windows',
          text: 'Windows 10 and 11 (x64) can now send traffic from every app over all of your connections at once, as Mac and Linux can. Setting up the network helper asks once through a User Account Control prompt; after that Lychee starts it without asking. Windows on ARM is not supported yet.'
        },
        {
          kind: 'improved',
          title: 'Fewer password prompts on Mac',
          text: 'The network helper now has a version of its own, so a Lychee update asks for the administrator password only when it changes the helper.'
        }
      ]
    },
    {
      version: 'v0.1.3',
      items: [
        {
          kind: 'new',
          title: 'Combine connections',
          text: 'The Network page can send traffic from every app over all of your connections at once, on Mac and Linux. Combining is off until you turn it on. On Mac, setting up its network helper the first time asks for an administrator password, and so does updating it after each Lychee update. The Linux AppImage asks each time Lychee starts the helper; deb and rpm installs need nothing extra once you are in the `lychee` group, which installing them with `sudo` does from your next login. The virtual adapter it adds stays hidden.'
        },
        {
          kind: 'improved',
          title: 'Linux network helper',
          text: 'On Linux, only the account that installed Lychee can use the network helper.'
        },
        {
          kind: 'fixed',
          title: 'Missing update feed',
          text: 'Check for Updates now says "No updates available yet" when the update feed is missing.'
        }
      ]
    },
    {
      version: 'v0.1.2',
      items: [
        {
          kind: 'new',
          title: 'Downloads sidebar',
          text: 'Filter downloads by status (downloading, queued, paused, needs attention, finished) or by file type, with counts. The sidebar can be collapsed, and Lychee remembers it.'
        },
        {
          kind: 'improved',
          title: 'File-type icons',
          text: 'Each download in the list now shows an icon for its file type.'
        },
        {
          kind: 'improved',
          title: 'About',
          text: 'About now shows the app version and links to tame.gg and the source on GitHub.'
        }
      ]
    },
    {
      version: 'v0.1.1',
      items: [
        {
          kind: 'new',
          title: 'Automatic updates',
          text: 'Lychee now checks cdn.tame.gg for new versions and installs them (on Mac, via Homebrew).'
        },
        {
          kind: 'fixed',
          title: 'Mac app opens again',
          text: 'The Mac build is now signed correctly (ad-hoc), so macOS no longer reports it as damaged.'
        }
      ]
    },
    {
      version: 'v0.1.0',
      items: [
        {
          kind: 'new',
          title: 'First Lychee release',
          text: 'Lychee is a tame.gg download accelerator: parallel connections across every network you have, pause and resume, torrents, and a browser extension for Chrome and Firefox. Based on Plexo by Anmol Kapil, MIT license.'
        }
      ]
    }
  ]
})(typeof window !== 'undefined' ? window : module.exports)
