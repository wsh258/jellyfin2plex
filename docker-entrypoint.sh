#!/bin/sh
# Runs the service as an unprivileged user.
#
# Started as root (the default): gives the data directory to the "node" user (uid 1000), as earlier
# versions ran as root and left root-owned 0600 files there, then runs this script again as "node".
# Started as any other user (compose "user:"): changes no ownership.
#
# Either way the last step is exec, so signals reach the service directly.
set -eu

fail() {
  echo "entrypoint: $*" >&2
  exit 1
}

warn() {
  echo "entrypoint: warning: $*" >&2
}

[ -n "${DATA_DIR:-}" ] || fail "DATA_DIR is empty"
case $DATA_DIR in
  /*) dir=$DATA_DIR ;;
  *) dir=$PWD/$DATA_DIR ;;
esac
# A symlink could point the ownership change anywhere.
[ ! -L "${dir%/}" ] || fail "DATA_DIR ($dir) is a symbolic link; set it to the directory itself"
# May fail here and succeed after dropping privileges, inside a directory only "node" can write to.
[ -d "$dir" ] || (umask 077 && mkdir -p -- "$dir") 2>/dev/null || true
if [ -d "$dir" ]; then
  dir=$(realpath "$dir")
fi
case $dir in
  '' | / | //) fail "DATA_DIR must not be /" ;;
esac

if [ "$(id -u)" = 0 ]; then
  if [ -d "$dir" ]; then
    # Root has no right to look inside another user's 0700 directory (CAP_DAC_OVERRIDE is not
    # granted), so own it while working and hand it over last.
    chown -h root "$dir" || warn "cannot change the owner of $dir"
    # find does not follow symlinks and chown -h changes a link itself; -xdev stays on this volume.
    # -depth: contents first, as a 0700 subdirectory is out of reach once handed over.
    find "$dir" -xdev -depth -mindepth 1 ! -user node -exec chown -h node:node {} + ||
      warn "cannot change the owner of everything in $dir"
    chown -h node:node "$dir" || warn "cannot change the owner of $dir"
  fi
  exec su-exec node "$0" "$@"
fi

hint="On the host, run: sudo chown -R $(id -u):$(id -g) <data directory>"

# Try it for real: permission bits alone miss ACLs and read-only mounts.
probe=$(mktemp "$dir/.write-test.XXXXXX" 2>/dev/null) ||
  fail "the data directory $dir is not writable by uid $(id -u). $hint"
rm -f -- "$probe"

# An unreadable state file would be taken for a missing one, and replaced.
for name in state.json idmap.json strm-probe.json plex.key plex.crt admin-token; do
  file=$dir/$name
  [ ! -e "$file" ] || head -c 1 -- "$file" >/dev/null 2>&1 ||
    fail "$file is not readable by uid $(id -u). $hint"
done

exec "$@"
