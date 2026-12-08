#!/usr/bin/env bash
# End-to-end test of lychee-netd's system-wide mode on Linux, driven over its control channel the
# way Lychee drives it. It needs internet access, passwordless sudo and two uplinks: two NICs, each
# with its own default route (for example a VM with two virtio-net NICs on separate NAT networks,
# with default routes at different metrics). It proves the helper merges them: during 20 parallel
# downloads through the TUN every adapter takes new flows and reports inbound traffic, and each NIC
# receives more than 1 MB. It also checks the TUN, the capture routes, off, crash safety, the stale
# socket, restart and quit, and that no policy rule or route is left after off and quit, or after a
# kill -9 once the helper has started again.
#
# Discovery only uses adapters that have a hardware device and a default route, and the helper has
# no way to force one in, so a veth pair cannot stand in for the second uplink. On a machine with
# one NIC (a CI runner) set LYCHEE_SMOKE_SINGLE_NIC=1: that skips the two-uplink checks and nothing
# else.
#
# Run it as a normal user, not under sudo. The control client runs as you, and the helper is started
# with sudo, which sets SUDO_UID so that only you can connect. As root the helper refuses a binary
# that a user can write, so the test installs a root-owned copy under /usr/local/lib and removes it
# afterwards.
#
# usage: native/netd/scripts/linux-e2e.sh [/abs/path/to/lychee-netd]
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
case $(uname -m) in aarch64 | arm64) ARCH=arm64 ;; *) ARCH=x64 ;; esac
BIN=$(realpath -m "${1:-$HERE/../../../build/netd/linux-$ARCH/lychee-netd}")
SOCK=/run/lychee-netd/netd.sock
E2E_DIR=/usr/local/lib/lychee-netd-e2e
HELPER=$E2E_DIR/lychee-netd
TUN=lychee-netd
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
  echo "linux-e2e: $*" >&2
  exit 2
}

[ "$(id -u)" -ne 0 ] || need "run this as a normal user with passwordless sudo, not as root"
[ -f "$BIN" ] || need "no helper at $BIN (build it with: node scripts/build-netd.mjs --target linux-$ARCH)"
for tool in go curl ip xargs; do
  command -v "$tool" >/dev/null || need "$tool is not installed"
done
sudo -n true 2>/dev/null || need "sudo asks for a password; this test needs passwordless sudo"
if pgrep -x lychee-netd >/dev/null; then need "a lychee-netd is already running; quit Lychee first"; fi

WORK=$(mktemp -d)
CLIENT=$WORK/smokeclient
FRAMES=$WORK/frames.log
SUDO_PID=""   # the sudo that runs the helper in the background
HELPER_PID="" # the helper itself, from its hello result
CLIENT_PID="" # the long-lived control session
cleanup() {
  # Quiet: bash would report each background job that the signals below end.
  exec 3>&- 2>/dev/null
  if [ -n "$CLIENT_PID" ]; then kill "$CLIENT_PID" 2>/dev/null; fi
  if [ -n "$HELPER_PID" ]; then
    sudo -n kill "$HELPER_PID" 2>/dev/null
  elif [ -n "$SUDO_PID" ]; then
    sudo -n kill "$SUDO_PID" 2>/dev/null
  fi
  if [ -n "$SUDO_PID" ]; then gone "$SUDO_PID" 10; fi
  sudo -n rm -f "$HELPER"
  sudo -n rmdir "$E2E_DIR" 2>/dev/null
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

# start_helper <log>: starts the helper with sudo in the background and waits until it listens.
start_helper() {
  local i
  sudo -n "$HELPER" serve --control "$SOCK" </dev/null >"$1" 2>&1 3>&- &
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

captured() { ip -4 route show | grep -cE '^(0\.0\.0\.0|128\.0\.0\.0)/1( |$)'; }
rx_bytes() { cat "/sys/class/net/$1/statistics/rx_bytes" 2>/dev/null || echo 0; }
check_internet() {
  local code
  code=$(curl -4 -s --max-time 10 -o /dev/null -w '%{http_code}' https://example.com)
  [ "$code" = 200 ] && pass "$1" || fail "$1: HTTP $code"
}
check_tun_gone() {
  ip link show "$TUN" >/dev/null 2>&1 && fail "$TUN still exists $1" || pass "$TUN is gone $1"
  [ "$(captured)" = 0 ] && pass "capture routes are gone $1" || fail "capture routes survived $1"
}
# policy_left: the policy rules and routes that keep replies on their adapter while merging and that
# are still in the kernel, one per line. These are the rules at priority 32700 and 32701, and any
# rule or route with the helper's protocol, 0x6c, which iproute2 prints as 108. They are not tied to
# the TUN, so kill -9 leaves them behind and the next helper start removes them.
policy_left() {
  local fam
  for fam in -4 -6; do
    ip "$fam" rule show 2>/dev/null |
      grep -E '^3270[01]:|[[:space:]]proto (108|0x6c)([[:space:]]|$)' | sed "s/^/ip $fam rule: /"
    ip "$fam" route show table all proto 108 2>/dev/null | sed "s/^/ip $fam route: /"
  done
}
check_policy_gone() {
  local left
  left=$(policy_left)
  if [ -z "$left" ]; then
    pass "no policy rules or routes are left $1"
  else
    fail "policy rules or routes are left $1:"
    sed 's/^/      /' <<<"$left"
  fi
}

echo "== build the control client"
(cd "$HERE" && go build -o "$CLIENT" smokeclient.go) || need "cannot build smokeclient.go"

echo "== install a root-owned copy of the helper at $HELPER"
sudo -n install -d -o root -g root -m 0755 "$E2E_DIR" &&
  sudo -n install -o root -g root -m 0755 "$BIN" "$HELPER" ||
  need "cannot install $HELPER"

echo "== start lychee-netd serve as root for uid $(id -u)"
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
  stop "discovery lists $listed usable adapter(s), not 2 (on a one-NIC machine set LYCHEE_SMOKE_SINGLE_NIC=1)"
fi
if [ "$TWO" = 1 ]; then
  echo "   waiting for every uplink to pass its internet check"
  wait_until 30 usable_at_least 2
fi

echo "== on: the TUN, the capture routes and HTTPS through the helper"
mark=$(field lines)
send on
if wait_until 30 state_is on; then
  pass "merging turned on over the control channel"
else
  fail "state is $(field state), want on $(field state_error)"
fi
routes=$(ip -4 route show dev "$TUN" 2>/dev/null)
if grep -q '^0\.0\.0\.0/1' <<<"$routes" && grep -q '^128\.0\.0\.0/1' <<<"$routes"; then
  pass "capture routes 0.0.0.0/1 and 128.0.0.0/1 are on $TUN"
else
  fail "capture routes missing: $routes"
fi
mtu=$(cat "/sys/class/net/$TUN/mtu" 2>/dev/null)
[ "$mtu" = 9000 ] && pass "TUN MTU is 9000" || fail "TUN MTU is ${mtu:-unknown}, want 9000"
# The residue checks below only mean something if the rules were there to begin with.
if ip -4 rule show | grep -qE '^32700:.*suppress_prefixlength 1'; then
  pass "rule 32700 is in place, so replies leave through the adapter they arrived on"
else
  fail "rule 32700 is missing while merging"
fi
check_internet "HTTPS works through $TUN"

if [ "$TWO" = 1 ]; then
  echo "== two uplinks: 20 parallel downloads through the TUN"
  wait_until 10 autopause_is armed && pass "autopause is armed, not held" ||
    fail "autopause is $(field autopause), want armed"
  wait_until 10 usable_at_least 2 "$mark"
  usable=$(field usable_max "$mark")
  [ "${usable:-0}" -ge 2 ] && pass "a stats event since on has adapters_usable $usable" ||
    fail "adapters_usable since on is at most ${usable:-0}, want 2 or more"
  flows0=()
  rx0=()
  for nic in $NICS; do
    flows0+=("$(adapter_value "$nic" total_flows)")
    rx0+=("$(rx_bytes "$nic")")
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
    rx=$(($(rx_bytes "$nic") - ${rx0[$i]}))
    echo "   $nic: total_flows $flows (+$new during the downloads), failed_flows $failed," \
      "peak link_in_bps $peak, NIC rx +$rx bytes"
    [ "$new" -gt 0 ] && pass "$nic took $new new flows" || fail "$nic took no new flows (total_flows $flows)"
    [ "$peak" -gt 0 ] && pass "$nic reported link_in_bps up to $peak" || fail "$nic never reported link_in_bps above 0"
    [ "$rx" -gt 1000000 ] && pass "$nic received $rx bytes" || fail "$nic received only $rx bytes, want more than 1 MB"
    i=$((i + 1))
  done
fi

echo "== off: the TUN and the routes go away, the internet still works"
send off
wait_until 10 state_is off && pass "merging turned off" || fail "state is $(field state), want off"
check_tun_gone "after off"
check_policy_gone "after off"
check_internet "internet works after off"

echo "== crash: kill -9 must not leave the machine offline, and leaves a stale socket"
send on
wait_until 30 state_is on || fail "state is $(field state) before the kill, want on"
# bash reports a background job that a signal ended on its own stderr; this one is expected.
exec 4>&2 2>/dev/null
sudo -n kill -9 "$HELPER_PID"
gone "$HELPER_PID" 10
survived=$?
gone "$SUDO_PID" 5 && wait "$SUDO_PID"
exec 2>&4 4>&-
[ "$survived" = 0 ] || stop "the helper survived kill -9"
SUDO_PID=""
HELPER_PID=""
close_session
check_tun_gone "after kill -9"
crash_left=$(policy_left)
if [ -n "$crash_left" ]; then
  echo "   kill -9 left $(grep -c . <<<"$crash_left") policy rule(s) and route(s) behind, as expected"
else
  skip "kill -9 left no policy rules or routes, so the restart has none to remove"
fi
check_internet "internet works after kill -9"
if [ ! -S "$SOCK" ]; then
  fail "the socket is gone after kill -9, want it left behind stale"
elif ! "$CLIENT" "$SOCK" status >/dev/null 2>"$WORK/stale.err" && grep -q 'connection refused' "$WORK/stale.err"; then
  pass "the socket is stale: still there, and it refuses connections"
else
  fail "the socket is not stale: $(cat "$WORK/stale.err")"
fi

echo "== restart removes what kill -9 left and replaces the stale socket; cleanup, on and quit then work"
ino=$(stat -c %i "$SOCK" 2>/dev/null)
start_helper "$WORK/helper-2.log" || stop "the helper did not start again"
[ "$(stat -c %i "$SOCK" 2>/dev/null)" != "$ino" ] && pass "the stale socket was replaced" ||
  fail "the socket was not replaced"
# The helper clears crash residue before it creates its socket, so this holds once it listens.
check_policy_gone "after the restart"
if [ -n "$crash_left" ]; then
  logged=$(grep -c '^cleanup: removed ' "$WORK/helper-2.log")
  [ "$logged" -gt 0 ] && pass "the restarted helper logged the $logged rule(s) and route(s) it removed" ||
    fail "the restarted helper did not log what it removed"
fi
# cleanup is what Repair network sends; it is only allowed while off.
if "$CLIENT" "$SOCK" cleanup on quit >"$WORK/quit.log" 2>&1; then
  pass "cleanup, on, then quit, were answered"
else
  fail "cleanup, on, then quit: $(tail -n 3 "$WORK/quit.log")"
fi
if gone "$SUDO_PID" 15; then
  wait "$SUDO_PID"
  code=$?
  SUDO_PID=""
  [ "$code" = 0 ] && pass "the helper exited 0 after quit" || fail "the helper exited $code after quit"
else
  fail "the helper is still running after quit"
fi
[ -e "$SOCK" ] && fail "the socket was left behind after quit" || pass "the socket was unlinked after quit"
check_tun_gone "after quit"
check_policy_gone "after quit"

finish
