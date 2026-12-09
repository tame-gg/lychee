#!/usr/bin/env node
// Builds a GitHub Release from the files in dist/, so the Releases page describes each file the
// same way the download page does (both use release/downloads.js).
//
//   node scripts/release-notes.mjs v0.1.0                   the release body: the version's
//                                                          release/changelog.js entry, then the
//                                                          downloads table
//   node scripts/release-notes.mjs v0.1.0      --files      the files to upload, one per line
//   node scripts/release-notes.mjs v0.1.0      --changelog  just the changelog entry; fails when
//                                                          there isn't one
//
// The notes describe only files the download page knows how to describe; the upload list adds
// what the app's updater reads, and nothing else electron-builder leaves in dist/.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { netdVersion, netdVersionAt } from './netd-version.mjs'

const require = createRequire(import.meta.url)
const { LycheeDownloads: downloads } = require('../release/downloads.js')
const { LycheeChangelog: changelog } = require('../release/changelog.js')

const REPO = 'tame-gg/lychee'
const SITE = 'https://tame.gg/projects/lychee/'

const [tag, arg] = process.argv.slice(2)
if (!tag || !/^v\d/.test(tag)) {
  console.error('usage: release-notes.mjs <tag, e.g. v0.1.0> [--files | --changelog]')
  process.exit(2)
}

const KIND = { new: 'New', faster: 'Faster', improved: 'Improved', fixed: 'Fixed' }
// Lychee runs only the network helper, lychee-netd, that it was built with, and the helper's
// version is a hash of its source (scripts/netd-version.mjs). An update that changes the helper
// replaces it, and on a Mac that takes one administrator password; the notes of such a release end
// with this line. The first release that ships the helper, v0.1.3, explains the prompts in its own
// entry, and releases before it shipped none, although their trees hold its source. v0.1.3's
// helper carries Lychee's version, 0.1.3, as no later helper does, so the release after it always
// gets the line.
const FIRST_HELPER_RELEASE = 'v0.1.3'
const NETD_RELEASE_NOTE =
  'On Mac, combining connections may ask once for an administrator password after this update, to set up or update the network helper. The Linux AppImage asks each time Lychee starts the helper; deb and rpm installs need nothing extra once you are in the `lychee` group, which installing them with `sudo` does from your next login.'
const root = fileURLToPath(new URL('..', import.meta.url))
const entry = changelog.find((candidate) => candidate.version === tag)
if (!entry) {
  console.error(`No ${tag} entry in release/changelog.js — add one, then tag again.`)
  process.exit(1)
}
if (arg === '--changelog') {
  console.log(whatsNew())
  process.exit(0)
}

const version = tag.slice(1)
// RPM names use a dot before the architecture; other builds use a hyphen or underscore.
const artifactName =
  /^lychee[-_](.+)(?:[-_](?:setup|x64|x86_64|amd64|arm64)\.[^.]+|\.(?:x86_64|aarch64)\.rpm)$/
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const files = readdirSync(dist)
  .filter((name) => name.match(artifactName)?.[1] === version && downloads.describe(name))
  .map((name) => ({
    name,
    path: join(dist, name),
    size: statSync(join(dist, name)).size,
    url: `https://github.com/${REPO}/releases/download/${tag}/${name}`
  }))

if (files.length === 0) {
  console.error(
    `No ${version} builds in dist/ — run the build:mac, build:win and build:linux scripts.`
  )
  process.exit(1)
}

if (arg === '--files') {
  // What the app's updater reads (src/main/updater.ts): each OS's latest*.yml (a GitHub-published
  // build never writes an rc*.yml), the zips macOS installs from, and blockmaps, which let an
  // update download only what changed.
  // Named after the build they belong to, so read its version the same way (1.0.0 must not take
  // 1.0.0-rc.15's).
  const buildOf = (name) => name.replace(/\.blockmap$/, '').replace(/-mac\.zip$/, '.zip')
  const updateFiles = readdirSync(dist).filter(
    (name) =>
      /^latest(-[a-z0-9-]+)?\.yml$/.test(name) ||
      ((name.endsWith('-mac.zip') || name.endsWith('.blockmap')) &&
        buildOf(name).match(artifactName)?.[1] === version)
  )
  // Without them the release is invisible to every installed app.
  const channelFiles = updateFiles.filter((name) => name.endsWith('.yml'))
  if (channelFiles.length === 0) {
    console.error('No latest*.yml in dist/ — the app could never update to this release.')
    process.exit(1)
  }
  // Channel files carry no version in their name, so one left over from an older build would
  // point every app at that build.
  for (const name of channelFiles) {
    if (!readFileSync(join(dist, name), 'utf-8').includes(`version: ${version}\n`)) {
      console.error(`dist/${name} isn't for ${version} — rebuild that platform.`)
      process.exit(1)
    }
  }
  console.log(
    [...files.map((file) => file.path), ...updateFiles.map((name) => join(dist, name))].join('\n')
  )
} else {
  console.log(whatsNew() + '\n\n' + downloads.markdown(files, SITE))
  console.error(`${files.length} files: ${files.map((file) => file.name).join(', ')}`)
}

function whatsNew() {
  return (
    "## What's new\n\n" +
    entry.items.map((item) => `- **${KIND[item.kind]}: ${item.title}.** ${item.text}`).join('\n') +
    (replacesHelper() ? `\n\n${NETD_RELEASE_NOTE}` : '')
  )
}

// Whether updating to this release may replace the helper a Mac has installed. The working tree is
// this release (the workflow checks out its tag), and each earlier release is read from its tag.
// The line goes on when this helper differs from that of the latest earlier release that is not a
// pre-release (no `-` in its version), or from that of any pre-release since then, which testers
// may have; a Mac coming from that stable release is then not asked when only a pre-release had
// another helper, which is why the line says "may". A Mac that skipped releases is not covered:
// one still on an older release whose helper differs from this one is asked even when the latest
// stable release has this helper and these notes lack the line. The release that changed the
// helper carried it, and comparing with every earlier release would put it on every release,
// since none after v0.1.3 has v0.1.3's helper. The changelog lists releases newest first; without
// a FIRST_HELPER_RELEASE entry (a test's changelog) no release ships a helper.
function replacesHelper() {
  const index = changelog.indexOf(entry)
  const first = changelog.findIndex((candidate) => candidate.version === FIRST_HELPER_RELEASE)
  if (first < 0 || index >= first) return false
  const earlier = changelog.slice(index + 1, first + 1).map((candidate) => candidate.version)
  const stable = earlier.findIndex((version) => !/^v\d+\.\d+\.\d+-/.test(version))
  const current = netdVersion(root)
  for (const version of stable < 0 ? earlier : earlier.slice(0, stable + 1)) {
    let before
    try {
      before = netdVersionAt(version, root)
    } catch (error) {
      // Saying that a Mac may ask is the safe side of not knowing.
      const reason = String(error instanceof Error ? error.message : error).split('\n')[0]
      console.error(
        `release-notes: cannot read the network helper of ${version} (${reason}), so the notes say that updating may ask for a password`
      )
      return true
    }
    if (before !== current) return true
  }
  return false
}
