#!/usr/bin/env bash
# Instabox mounts a small tmpfs at /tmp. Put the Go linker's temporary output on
# the persistent disk, then run the repository's shared Debian setup script.
# Instabox's outbound proxy has short lease windows, so a long download can be
# reset; the shared setup script is idempotent, so retry it in place.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp_dir="${HOME}/.cache/tmp"
mkdir -p "$tmp_dir"
export TMPDIR="$tmp_dir"
export GOTMPDIR="$tmp_dir"

attempts="${INSTABOX_SETUP_ATTEMPTS:-5}"
status=1
for attempt in $(seq 1 "$attempts"); do
  if "$root/.agents/setup"; then
    exit 0
  else
    status=$?
  fi
  if [ "$attempt" -lt "$attempts" ]; then
    echo "[instabox-setup] setup attempt $attempt failed (exit $status); retrying in 20s" >&2
    sleep 20
  fi
done
echo "[instabox-setup] setup failed after $attempts attempts (last exit $status)" >&2
exit "$status"
