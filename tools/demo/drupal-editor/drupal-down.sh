#!/usr/bin/env bash
# Removes ONLY the isolated test container recorded by drupal-up.sh.
# Keeps the secrets/config in the state directory unless --purge is given.
set -euo pipefail

state="${FOLIWAKE_DEMO_STATE_DIR:-$HOME/.foliwake-demo/drupal-editor}"
prefix="foliwake-test-drupal-editor-"

if [ -s "$state/container" ]; then
  name="$(cat "$state/container")"
  case "$name" in
    "$prefix"*) docker rm -f "$name" >/dev/null 2>&1 && echo "removed $name" || echo "$name was not running" ;;
    *) echo "refusing unexpected container name in $state/container" >&2; exit 1 ;;
  esac
  rm -f "$state/container" "$state/port"
else
  echo "no recorded container"
fi

if [ "${1:-}" = "--purge" ]; then
  rm -f "$state/secrets.env" "$state/config.env"
  echo "purged state in $state"
fi
