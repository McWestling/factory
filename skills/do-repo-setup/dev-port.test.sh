#!/bin/sh
# Self-check for dev-port: sh skills/do-repo-setup/dev-port.test.sh
# Uses a temporary XDG_STATE_HOME and temporary git repos. Assumes nothing
# else on this machine is listening on 20000-20029 or 21000. Client ports 55002 and 55003 must be free.
set -eu

script="$(cd "$(dirname "$0")" && pwd)/dev-port"
tmp=$(cd "$(mktemp -d)" && pwd -P)
listener=
cleanup() {
  # shellcheck disable=SC2086 # $listener is a list of pids
  if [ -n "$listener" ]; then kill $listener 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
export XDG_STATE_HOME="$tmp/state"
registry="$XDG_STATE_HOME/factory/dev-ports"

fail() { echo "FAIL: $*" >&2; exit 1; }
repo() { git init -q "$tmp/$1"; }
port_in() { (cd "$tmp/$1" && "$script"); }

repo a
repo b
mkdir -p "$(dirname "$registry")"
printf '%s 55000\n%s 55010\n' "$tmp/a" "$tmp/b" > "$registry"
base=$(port_in a)
[ "$base" = 20000 ] || fail "move old registrations below temporary ports"
python3 - "$base" <<'PYTHON'
import errno
import socket
import sys

host = "127.0.0.1"
base = int(sys.argv[1])
app = socket.create_server((host, base))
db = socket.create_server((host, base + 1))
# Pin the two source ports from the Linux reproduction without changing host settings.
clients = [socket.create_connection(db.getsockname(), source_address=(host, port))
           for port in (55002, 55003)]
legacy = socket.socket()
try:
    legacy.bind((host, 55002))
except OSError as error:
    if error.errno != errno.EADDRINUSE:
        raise
else:
    raise AssertionError("expected a collision on the legacy browser port")
browser = socket.socket()
browser.bind((host, base + 2))
browser.listen()
PYTHON
[ "$(port_in a)" = 20000 ] || fail "same worktree should get the same port"
[ "$(port_in b)" = 20010 ] || fail "second worktree should get 20010"
echo "ok: sticky, distinct, lowest first"

rm -rf "$tmp/a"
repo c
[ "$(port_in c)" = 20000 ] || fail "a removed worktree's block should be reused"
grep -q "^$tmp/a " "$registry" && fail "removed worktree should be pruned"
echo "ok: removed worktree's block reused"

rm -rf "$tmp/b" "$tmp/c"
nc -l 127.0.0.1 20004 >/dev/null 2>&1 &
listener=$!
nc -6 -l ::1 20019 >/dev/null 2>&1 &
listener="$listener $!"
sleep 1
repo d
[ "$(port_in d)" = 20020 ] || fail "listening offsets (IPv4 and IPv6) should be skipped"
echo "ok: listening port skipped"

rm -rf "$tmp/d"
: > "$registry"
claim() {
  while [ "$i" -lt "$1" ]; do
    mkdir "$tmp/full $i"
    echo "$tmp/full $i $((20000 + i * 10))" >> "$registry"
    i=$((i + 1))
  done
}
i=0
claim 100
repo f
[ "$(port_in f)" = 21000 ] || fail "the 101st worktree should get 21000"
grep -q "^$tmp/full 0 20000\$" "$registry" || fail "existing entries should keep their ports"
echo "ok: range reaches past the first 100 blocks"

rm -rf "$tmp/f"
claim 500
cp "$registry" "$tmp/before"
repo e
if port_in e 2>"$tmp/err"; then fail "a full range should exit non-zero"; fi
grep -q "all 500 port blocks (20000-24999)" "$tmp/err" || fail "a full range should name 500 blocks and the range"
grep -q "Clear finished worktrees" "$tmp/err" || fail "a full range should name the Runner's clear command"
cmp -s "$registry" "$tmp/before" || fail "a full range should leave the registry alone"
[ -d "$registry.lock" ] && fail "the lock should be removed on failure"
echo "ok: full range fails cleanly"

echo "all dev-port checks passed"
