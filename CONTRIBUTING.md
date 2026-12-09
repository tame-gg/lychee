# Contributing to Lychee

Thanks for taking a look at Lychee. It's a small project, so the process is intentionally lightweight.

## Setup

```bash
git clone https://github.com/tame-gg/lychee.git
cd lychee
npm install
npm run dev
```

Requires Node.js 22.12+ and npm 9+, on Windows, macOS, or Linux. Packaging (`npm run build` and every `build:*` script) also needs Go 1.27+ for the network helper, `lychee-netd` (`native/netd`, built by `npm run build:netd`). The helper is always built with the exact Go release that `go.mod`'s `toolchain` line names: the build sets `GOTOOLCHAIN` to it, and Go downloads that release through its module proxy the first time if it is not the one installed. The helper's Go tests (`npm run test:netd`) need no root; on macOS a few of them skip unless the loopback aliases `sudo ifconfig lo0 alias 127.0.0.2/32` and `127.0.0.3/32` exist.

## Packaging

- **macOS**: `npm run build:mac` writes `dist/mac/Lychee.app`. A build made on your own Mac isn't quarantined, so it opens without the first-launch step.
- **Windows**: `npm run build:win`, from PowerShell, writes the installer to `dist/`. For an app you run without installing, use `npm run build:unpack` and open `dist/win-unpacked/lychee.exe`.
- **Linux**: `npm run build:linux` writes the AppImage and `.deb` packages to `dist/`. Installing the `.deb` or `.rpm` makes the network helper runnable by the installing user only (system group `lychee`, joined at the next login); other users are asked for an administrator password instead.

Local builds are unsigned, except on macOS, where they are ad-hoc signed.

## Before opening a PR

```bash
npm run lint
npm run typecheck
npm run format
npm run test:unit
npm run test:netd
npm run test:e2e:smoke
```

CI runs these checks on every pull request, with formatting checked rather than applied — if it flags something, `npm run format` fixes it. The workflows in `.github/workflows`:

- `ci.yml`, on every pull request: lint, typecheck, the format check, the unit tests, the helper's Go tests and `go vet` for its Windows and macOS builds; the e2e smoke suite and the connection-merging specs, which need no real helper; a Linux package; and on Windows, the torrent engine and connection pinning.
- `netd.yml`, when a pull request touches the network helper (`native/netd`, its build and packaging scripts, `src/main/network`, the merge files in `src/shared`, `electron-builder.yml`, `build/` or the helper's e2e specs): the Go tests on macOS with the race detector, both macOS packages with a signature and architecture check of the helper inside each, the real-helper spec on macOS and Linux, and the Linux root smoke test.
- `netd-windows.yml`, when one touches the helper or its Windows install: the Go tests on Windows, and the helper installed, started and removed on a Windows runner.

`main` takes changes by pull request only: direct pushes and force-pushes are rejected, and CI has to be green before a PR can merge.

Please describe how you checked your change manually (which URL/file size/interfaces you tried) in the PR description.

## End-to-end tests

`e2e/` drives the real built app through the same `window.lychee` API the renderer uses, against a local test server that can drop, stall, corrupt or hold any response at an exact byte. Every test also runs automatic checks: a `completed` download must match the source byte for byte, and anything else must leave no file, part files or open handles behind. The app's window stays hidden while tests run.

```bash
npm run test:e2e:smoke          # what CI runs on every PR (~1 min)
npm run test:e2e                # everything, including @disk and @chaos
LYCHEE_CHAOS_RUNS=50 npx playwright test e2e/chaos.spec.ts   # more random sequences
LYCHEE_CHAOS_SEED=<seed> npx playwright test e2e/chaos.spec.ts  # replay a chaos failure
```

Tests build the app first; set `LYCHEE_E2E_SKIP_BUILD=1` when `out/` is already fresh. Known bugs are written as `test.fail(...)` — when a fix lands, Playwright reports the test as unexpectedly passing, and the marker comes off. Retries are deliberately off: a download test that passes only on a retry has found a race.

### The network helper

`npm run test:netd` runs `go vet` and the Go tests of `lychee-netd`. The specs for its control channel and Lychee's side of it (`e2e/netd*.spec.ts`, `e2e/merge*.spec.ts`, `e2e/networkPage.spec.ts`) run against a fake helper and need neither Go nor administrator rights; [`e2e/netd/README.md`](e2e/netd/README.md) describes the fake.

`e2e/netdReal.spec.ts` runs the real helper through Lychee's own launcher and controller. It changes this machine's routing and runs commands as root, so it is skipped unless `LYCHEE_E2E_REAL_NETD=1` is set. Run it as a normal user with passwordless sudo (`sudo -n true` must succeed without a terminal), with Go and curl installed, and on macOS with no Lychee helper installed:

```bash
LYCHEE_E2E_REAL_NETD=1 npx playwright test e2e/netdReal.spec.ts
```

It builds the helper for this machine first; `LYCHEE_E2E_SKIP_BUILD=1` reuses one already built from the current helper source. [`e2e/netd/README.md`](e2e/netd/README.md) lists its other settings. The helper's own smoke tests, `native/netd/scripts/linux-e2e.sh`, `macos-smoke.sh` and `windows-smoke.ps1`, drive it over the control channel and check that two connections are really combined; each script's header says what it needs.

## Making changes

- Keep PRs focused — one fix or feature per PR is easier to review than a bundle of unrelated changes.
- Match the existing code style (enforced by `eslint`/`prettier`, run `npm run format` before committing).
- If you're changing download/networking behavior (`src/main/download/`, `src/main/network/`), explain the reasoning in the PR — a lot of the logic there (resume/retry/stall handling) exists to avoid subtle data-corruption bugs, so tradeoffs matter more than usual.
- UI changes: a screenshot or short screen recording in the PR description is very helpful.

## Releasing

A release ships nine files: `Lychee` for macOS (Apple silicon and Intel `.dmg`), Windows (one installer for x64 and ARM64) and Linux (`AppImage`, `.deb`, and `.rpm`, x86_64 and ARM64). The download links on [tame.gg/projects/lychee](https://tame.gg/projects/lychee) point at the latest GitHub Release, and the release notes label each file from its name (`release/downloads.js`), so keep the naming in `electron-builder.yml` intact.

First bump the version and add its entry at the top of `release/changelog.js`, in one PR. The entry becomes the release notes, and a tag without one stops before building. `lychee-netd` has a version of its own, a hash of its source (`scripts/netd-version.mjs`, `node scripts/netd-version.mjs` prints it), and Lychee runs only the helper it was built with. So a release that changes the helper's source in `native/netd` (its tests and the test tools in `native/netd/scripts` aside), its `go.mod` or `go.sum`, or either file that sets how it is built (`scripts/netd-version.mjs` holds the build arguments and environment, `scripts/netd-toolchain.mjs` the Go release), even only a comment in them, replaces the helper, and on a Mac that asks for the administrator password; a release that leaves them alone does not. v0.1.3's helper carries Lychee's version instead, so the release after it replaces the helper whatever it changes. `scripts/release-notes.mjs` compares the helper with that of the previous release that is not a pre-release and of the pre-releases since, read from their tags, and the notes of a release whose helper differs end with: "On Mac, combining connections may ask once for an administrator password after this update, to set up or update the network helper. The Linux AppImage asks each time Lychee starts the helper; deb and rpm installs need nothing extra once you are in the `lychee` group, which installing them with `sudo` does from your next login."

```bash
npm version <version> --no-git-tag-version     # e.g. 0.1.1
# add the v<version> entry to release/changelog.js, open the PR, merge it
git checkout main && git pull
git tag v<version> && git push origin v<version>
```

The tag runs `.github/workflows/release.yml`: it builds every OS and leaves a draft GitHub Release with the changelog entry and the downloads table. Check the draft and publish it. Publishing is what ships it: it becomes the Latest release, and within a few hours every running Lychee downloads it in the background and offers a restart. Leave rc releases unmarked as pre-release: the app only updates to Latest, which a pre-release never is. Mark one pre-release (a beta after 1.0, say) to keep it from everyone's automatic updates. A build to throw away? Delete the draft and the tag.

Besides the downloads, a release carries what the app's updater reads (`src/main/updater.ts`): the `latest*.yml` channel files, the macOS `.zip`s and the blockmaps. `scripts/release-notes.mjs --files` lists them; the download page ignores them.

macOS only installs signed updates. The release workflow signs and notarizes the Mac build when these repository secrets are set: `MAC_CERTIFICATE_P12_BASE64` and `MAC_CERTIFICATE_PASSWORD` (a Developer ID Application certificate), and `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` (an App Store Connect API key). Without them a Mac that finds an update sends you to the website for it.

## Reporting bugs

Open a GitHub issue with:

- Operating system and version
- What you were downloading (URL if it's public, or roughly: file size, server type)
- Which network interfaces were involved
- Console/error output if there was a crash

## Ideas / feature requests

Open an issue to discuss before writing a lot of code — happy to talk through approach first, especially for anything touching the chunking/resume logic.
