#!/usr/bin/env bash
# Install a checksum-pinned distribution, preserving Sparkle's signed helpers and symlinks.
set -euo pipefail
destination="${1:?framework parent directory}"
version=2.11.1
digest=d1ab0b72bb04127d1bc3c530a65521a69399149c772d18937e4b5a18a73ade98
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fLsS --retry 3 "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-$version.tar.xz" -o "$tmp/Sparkle.tar.xz"
echo "$digest  $tmp/Sparkle.tar.xz" | shasum -a 256 -c -
tar -xf "$tmp/Sparkle.tar.xz" -C "$tmp" Sparkle.framework
mkdir -p "$destination"
rm -rf "$destination/Sparkle.framework"
ditto "$tmp/Sparkle.framework" "$destination/Sparkle.framework"
