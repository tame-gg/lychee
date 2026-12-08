#!/usr/bin/env bash
# Smoke test of lychee-netd's system-wide mode on macOS, driven over its control channel the way
# Lychee drives it. It needs sudo and internet access. It installs the root-owned helper copy and the
# exact sudoers rule of spec section 3.3, checks what the rule allows, and starts the helper through
# it with `sudo -n`. Then it checks the utun, the capture routes, relaying, off, crash safety, the
# stale socket, restart and quit.
#
# With two usable adapters (Wi-Fi plus Ethernet or a USB tether) it also proves the helper merges
# them: during 20 parallel downloads through the utun every adapter takes new flows and reports
# inbound traffic. A machine with one (a CI runner) sets LYCHEE_SMOKE_SINGLE_NIC=1, which skips
# those checks and nothing else.
#
# Run it as a normal user, not under sudo; it asks for your password once. An installed Lychee helper
# and sudoers rule are set aside for the run and put back afterwards.
#
# usage: native/netd/scripts/macos-smoke.sh [/abs/path/to/lychee-netd]
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
case $(uname -m) in arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
BIN=${1:-$HERE/../../../build/netd/mac-$ARCH/lychee-netd}
HELPER_DIR=/Library/PrivilegedHelperTools
HELPER=$HELPER_DIR/gg.tame.lychee.netd
SOCK=/var/run/lychee-netd/netd.sock
SUDOERS=/etc/sudoers.d/lychee-netd
# sudo ignores files in sudoers.d whose names contain a dot, so a rule set aside here is inactive.
SAVED=.smoke-saved
USER_NAME=$(id -un)
DOWNLOAD='https://speed.cloudflare.com/__down?bytes=20000000'
fails=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }
skip() { echo "SKIP  $*"; }
finish() {
  local log
  if [ "$fails" -gt 0 ]; then
    for log in "$WORK"/helper-*.log; do
      [ -f "$log" ] && tail -n 20 "$log" | sed "s/^/      $(basename "$log" .log): /"
    done
  fi
  echo
  [ "$fails" -eq 0 ] && echo "ALL CHECKS PASSED" || echo "$fails CHECK(S) FAILED"
  exit "$fails"
}
stop() {
  fail "$*"
  finish
}
need() {
  echo "macos-smoke: $*" >&2
  exit 2
}

[ "$(id -u)" -ne 0 ] || need "run this as a normal user, not as root"
[ -f "$BIN" ] || need "no helper at $BIN (build it with: node scripts/build-netd.mjs --target mac-$ARCH)"
BIN=$(cd "$(dirname "$BIN")" && pwd)/$(basename "$BIN")
[[ $USER_NAME =~ ^[A-Za-z0-9._-]+$ ]] || need "the account name '$USER_NAME' cannot go in a sudoers rule as is"
for tool in go curl; do
  command -v "$tool" >/dev/null || need "$tool is not installed"
done
if pgrep -f "^$HELPER serve" >/dev/null; then need "Lychee's helper is running; quit Lychee first"; fi
for f in "$HELPER" "$SUDOERS"; do
  [ ! -e "$f$SAVED" ] || need "$f$SAVED is left from an interrupted run; put it back with: sudo mv $f$SAVED $f"
done
echo "== sudo (asks for your password once)"
sudo -v || need "sudo failed"

WORK=$(mktemp -d)
CLIENT=$WORK/smokeclient
FRAMES=$WORK/frames.log
SUDO_PID=""   # the sudo that runs the helper in the background
HELPER_PID="" # the helper itself, from its hello result
CLIENT_PID="" # the long-lived control session
INSTALLED=0   # the test's helper copy and rule may be in place
cleanup() {
  local f
  # Quiet: bash would report each background job that the signals below end.
  exec 3>&- 2>/dev/null
  if [ -n "$CLIENT_PID" ]; then kill "$CLIENT_PID" 2>/dev/null; fi
  if [ -n "$HELPER_PID" ]; then
    sudo kill "$HELPER_PID" 2>/dev/null
  elif [ -n "$SUDO_PID" ]; then
    sudo kill "$SUDO_PID" 2>/dev/null
  fi
  if [ -n "$SUDO_PID" ]; then gone "$SUDO_PID" 10; fi
  # A set-aside file is always this run's: the checks at the start refuse to run over one.
  for f in "$HELPER" "$SUDOERS"; do
    if sudo test -e "$f$SAVED"; then
      sudo mv -f "$f$SAVED" "$f" && echo "   put back $f" || echo "   could not put back $f from $f$SAVED"
    elif [ "$INSTALLED" = 1 ]; then
      sudo rm -f "$f"
    fi
  done
  if [ "$INSTALLED" = 1 ]; then
    sudo rm -f "$SOCK"
    sudo rmdir "$(dirname "$SOCK")" 2>/dev/null
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# alive <pid>: the process exists and is not a zombie. ps works on root's processes too.
alive() {
  local st
  st=$(ps -o stat= -p "$1" 2>/dev/null) && [ -n "$st" ] && [ "${st#Z}" = "$st" ]
}
# gone <pid> <seconds>: waits for a process to exit; fails if it is still running at the end.
gone() {
  local i
  for ((i = 0; i < $2 * 4; i++)); do
    alive "$1" || return 0
    sleep 0.25
  done
  ! alive "$1"
}
# wait_until <seconds> <command...>: runs the command every quarter second until it succeeds.
wait_until() {
  local i n=$(($1 * 4))
  shift
  for ((i = 0; i < n; i++)); do
    "$@" && return 0
    sleep 0.25
  done
  "$@"
}

# The session's frames, read through the client's -summary mode (see smokeclient.go).
summary() { "$CLIENT" -summary "$FRAMES" "${1:-0}"; }
# field <key> [skip]: the first value of a summary record.
field() { summary "${2:-0}" | awk -F'\t' -v k="$1" '$1 == k { print $2; exit }'; }
# adapter_value <name> <key> [skip]: one value of an adapter record, 0 if there is none.
adapter_value() {
  summary "${3:-0}" | awk -F'\t' -v n="$1" -v k="$2" '
    $1 == "adapter" && $2 == n { for (i = 3; i <= NF; i++) if (index($i, k "=") == 1) v = substr($i, length(k) + 2) }
    END { print v + 0 }'
}
has() { [ -n "$(field "$1")" ]; }
state_is() { [ "$(field state)" = "$1" ]; }
autopause_is() { [ "$(field autopause)" = "$1" ]; }
usable_at_least() { [ "$(field usable_max "${2:-0}")" -ge "$1" ] 2>/dev/null; }
stats_since() { [ "$(field stats "$1")" -ge "$2" ] 2>/dev/null; }

# start_helper <log>: starts the helper through the sudoers rule in the background and waits until
# it listens. -k ignores sudo's cached credentials, so only the rule's NOPASSWD can let it run.
start_helper() {
  local i
  sudo -n -k "$HELPER" serve --control "$SOCK" </dev/null >"$1" 2>&1 3>&- &
  SUDO_PID=$!
  for ((i = 0; i < 60; i++)); do
    grep -qxF "listening on $SOCK" "$1" && return 0
    alive "$SUDO_PID" || break
    sleep 0.25
  done
  sed 's/^/      helper: /' "$1"
  return 1
}
# open_session: starts the long-lived control session. send writes requests to it; its frames go
# to $FRAMES.
open_session() {
  rm -f "$WORK/in"
  mkfifo "$WORK/in"
  "$CLIENT" "$SOCK" <"$WORK/in" >"$FRAMES" 2>"$WORK/client.err" &
  CLIENT_PID=$!
  exec 3>"$WORK/in"
}
# send <request>: the subshell ignores SIGPIPE, so writing to a session that has ended fails
# instead of killing the script.
send() { (trap '' PIPE && echo "$1" >&3) 2>/dev/null; }
close_session() {
  exec 3>&-
  if [ -n "$CLIENT_PID" ]; then
    gone "$CLIENT_PID" 5 || kill "$CLIENT_PID" 2>/dev/null
    wait "$CLIENT_PID" 2>/dev/null
    CLIENT_PID=""
  fi
}

captured() { netstat -rn -f inet | grep -cE '^(0/1|128.0/1) '; }
check_internet() {
  local code
  code=$(curl -4 -s --max-time 10 -o /dev/null -w '%{http_code}' https://example.com)
  [ "$code" = 200 ] && pass "$1" || fail "$1: HTTP $code"
}
# refused <args...>: sudo -n refuses to run the command without a password. sudo exits 1 then;
# the helper never exits 1 (spec section 2.7), so a command that did run cannot pass for refused.
refused() {
  sudo -n -k "$@" </dev/null >/dev/null 2>&1
  [ $? -eq 1 ]
}

echo "== build the control client"
(cd "$HERE" && go build -o "$CLIENT" smokeclient.go) || need "cannot build smokeclient.go"

echo "== install the root-owned helper copy and the exact sudoers rule"
for f in "$HELPER" "$SUDOERS"; do
  if sudo test -e "$f"; then
    sudo mv -f "$f" "$f$SAVED" || stop "cannot set aside $f"
    echo "   set aside $f as $f$SAVED"
  fi
done
INSTALLED=1
[ -d "$HELPER_DIR" ] || sudo install -d -o root -g wheel -m 0755 "$HELPER_DIR"
sudo install -o root -g wheel -m 0755 "$BIN" "$HELPER" || stop "cannot install $HELPER"
RULE="# Written by Lychee: $USER_NAME may start the network helper without a password.
$USER_NAME ALL=(root) NOPASSWD: $HELPER serve --control $SOCK"
tmp=$(mktemp)
printf '%s\n' "$RULE" >"$tmp"
if sudo visudo -cf "$tmp" >/dev/null 2>&1; then
  pass "visudo accepts the rule"
else
  fail "visudo rejected the rule"
fi
sudo install -o root -g wheel -m 0440 "$tmp" "$SUDOERS"
rm -f "$tmp"

echo "== the rule allows exactly the launch command line"
sudo -n -k -l "$HELPER" serve --control "$SOCK" >/dev/null 2>&1 && pass "sudo -n -l accepts the exact launch" ||
  fail "sudo -n -l rejected the exact launch"
if sudo -n -k true 2>/dev/null; then
  skip "this account runs any command with sudo -n, so the rule's refusals cannot be observed"
else
  refused "$HELPER" version && pass "sudo -n refuses 'version'" || fail "sudo -n ran 'version'"
  refused "$HELPER" serve --control /tmp/lychee-smoke.sock && pass "sudo -n refuses another control path" ||
    fail "sudo -n ran the helper with another control path"
  refused "$HELPER" serve --control "$SOCK" extra && pass "sudo -n refuses a trailing argument" ||
    fail "sudo -n ran the helper with a trailing argument"
fi

echo "== start the helper through the passwordless rule"
start_helper "$WORK/helper-1.log" && pass "control socket created at $SOCK" || stop "the helper did not start"
open_session
if ! wait_until 10 has pid; then
  sed 's/^/      client: /' "$WORK/client.err" "$FRAMES"
  stop "no hello result"
fi
HELPER_PID=$(field pid)
send subscribe
send list_adapters
wait_until 10 has listed || stop "no list_adapters result"

echo "== discovery"
NICS=$(summary | awk -F'\t' '$1 == "listed_name" { print $2 }')
listed=$(field listed)
echo "   usable: ${NICS//$'\n'/ }"
summary | awk -F'\t' '$1 == "skipped" { printf "   skipped %s: %s\n", $2, $3 }'
TWO=0
if [ "${LYCHEE_SMOKE_SINGLE_NIC:-0}" = 1 ]; then
  skip "LYCHEE_SMOKE_SINGLE_NIC=1, so the two-uplink checks do not run"
elif [ "$listed" -ge 2 ]; then
  pass "discovery lists $listed usable adapters"
  TWO=1
else
  stop "discovery lists $listed usable adapter(s), not 2 (with one, set LYCHEE_SMOKE_SINGLE_NIC=1)"
fi
if [ "$TWO" = 1 ]; then
  echo "   waiting for every uplink to pass its internet check"
  wait_until 30 usable_at_least 2
fi

echo "== on: the utun, the capture routes and HTTPS through the helper"
mark=$(field lines)
send on
if wait_until 30 state_is on; then
  pass "merging turned on over the control channel"
else
  fail "state is $(field state), want on $(field state_error)"
fi
UTUN=$(field tun)
[ "$UTUN" != - ] && ifconfig "$UTUN" >/dev/null 2>&1 && pass "the helper's adapter $UTUN exists" ||
  fail "no adapter for tun.name '$UTUN'"
[ "$(captured)" = 2 ] && pass "capture routes 0/1 and 128.0/1 are present" || fail "capture routes: $(captured), want 2"
check_internet "HTTPS works through $UTUN"

if [ "$TWO" = 1 ]; then
  echo "== two uplinks: 20 parallel downloads through the utun"
  wait_until 10 autopause_is armed && pass "autopause is armed, not held" ||
    fail "autopause is $(field autopause), want armed"
  wait_until 10 usable_at_least 2 "$mark"
  usable=$(field usable_max "$mark")
  [ "${usable:-0}" -ge 2 ] && pass "a stats event since on has adapters_usable $usable" ||
    fail "adapters_usable since on is at most ${usable:-0}, want 2 or more"
  flows0=()
  for nic in $NICS; do
    flows0+=("$(adapter_value "$nic" total_flows)")
  done
  mark=$(field lines)
  seq 20 | xargs -P20 -I{} curl -4 -s -o /dev/null --max-time 20 "$DOWNLOAD"
  # Two more stats events, so the latest one covers the end of the downloads.
  done_mark=$(field lines)
  wait_until 5 stats_since "$done_mark" 2
  i=0
  for nic in $NICS; do
    flows=$(adapter_value "$nic" total_flows)
    new=$((flows - ${flows0[$i]}))
    failed=$(adapter_value "$nic" failed_flows)
    peak=$(adapter_value "$nic" link_in_bps_max "$mark")
    bytes=$(adapter_value "$nic" bytes_in)
    echo "   $nic: total_flows $flows (+$new during the downloads), failed_flows $failed," \
      "peak link_in_bps $peak, bytes_in $bytes"
    [ "$new" -gt 0 ] && pass "$nic took $new new flows" || fail "$nic took no new flows (total_flows $flows)"
    [ "$peak" -gt 0 ] && pass "$nic reported link_in_bps up to $peak" || fail "$nic never reported link_in_bps above 0"
    i=$((i + 1))
  done
fi

echo "== off: the capture routes go away, the internet still works"
send off
wait_until 10 state_is off && pass "merging turned off" || fail "state is $(field state), want off"
[ "$(captured)" = 0 ] && pass "capture routes are gone after off" || fail "capture routes survived off"
check_internet "internet works after off"

echo "== crash: kill -9 must not leave the machine offline, and leaves a stale socket"
send on
wait_until 30 state_is on || fail "state is $(field state) before the kill, want on"
UTUN=$(field tun)
# bash reports a background job that a signal ended on its own stderr; this one is expected.
exec 4>&2 2>/dev/null
sudo kill -9 "$HELPER_PID"
gone "$HELPER_PID" 10
survived=$?
gone "$SUDO_PID" 5 && wait "$SUDO_PID"
exec 2>&4 4>&-
[ "$survived" = 0 ] || stop "the helper survived kill -9"
SUDO_PID=""
HELPER_PID=""
close_session
[ "$(captured)" = 0 ] && pass "capture routes are gone after kill -9" || fail "capture routes survived kill -9"
ifconfig "$UTUN" >/dev/null 2>&1 && fail "$UTUN survived kill -9" || pass "$UTUN is gone after kill -9"
check_internet "internet works after kill -9"
if [ ! -S "$SOCK" ]; then
  fail "the socket is gone after kill -9, want it left behind stale"
elif ! "$CLIENT" "$SOCK" status >/dev/null 2>"$WORK/stale.err" && grep -q 'connection refused' "$WORK/stale.err"; then
  pass "the socket is stale: still there, and it refuses connections"
else
  fail "the socket is not stale: $(cat "$WORK/stale.err")"
fi

echo "== restart replaces the stale socket, then on and quit exit cleanly"
ino=$(stat -f %i "$SOCK" 2>/dev/null)
start_helper "$WORK/helper-2.log" || stop "the helper did not start again"
[ "$(stat -f %i "$SOCK" 2>/dev/null)" != "$ino" ] && pass "the stale socket was replaced" ||
  fail "the socket was not replaced"
if "$CLIENT" "$SOCK" on quit >"$WORK/quit.log" 2>&1; then
  pass "on, then quit, were answered"
else
  fail "on, then quit: $(tail -n 3 "$WORK/quit.log")"
fi
UTUN=$("$CLIENT" -summary "$WORK/quit.log" | awk -F'\t' '$1 == "tun" { print $2; exit }')
if gone "$SUDO_PID" 15; then
  wait "$SUDO_PID"
  code=$?
  SUDO_PID=""
  [ "$code" = 0 ] && pass "the helper exited 0 after quit" || fail "the helper exited $code after quit"
else
  fail "the helper is still running after quit"
fi
[ -e "$SOCK" ] && fail "the socket was left behind after quit" || pass "the socket was unlinked after quit"
[ "$(captured)" = 0 ] && pass "capture routes are gone after quit" || fail "capture routes survived quit"
[ "${UTUN:--}" != - ] && ifconfig "$UTUN" >/dev/null 2>&1 && fail "$UTUN survived quit" || pass "the utun is gone after quit"

finish
