#!/usr/bin/env bash
# Starts an ISOLATED Drupal (Drupal demo profile) container with the foliwake module
# mounted read-only and enabled. Never touches the read-only stand on :8888.
#
# Reuses the container recorded in the state directory when it still exists.
# Test tokens are generated randomly into "$STATE_DIR/secrets.env" (mode 0600)
# and passed to the container with --env-file; they are never printed.
#
# Environment (all optional):
#   FOLIWAKE_DEMO_STATE_DIR   state directory (default ~/.foliwake-demo/drupal-editor)
#   FOLIWAKE_DRUPAL_PORT      host port on 127.0.0.1 (default 18889)
#   FOLIWAKE_DRUPAL_IMAGE     image (default drupal-umami-demo:snapshot)
#   FOLIWAKE_ORIGIN           Foliwake integration origin as seen from the container
#                             (default http://host.docker.internal:18890)
#   FOLIWAKE_CONNECTION       connection ID (default umami)
#   FOLIWAKE_ALLOW_DEV_ORIGIN 1 = allow http:// and private-network origins (default 1, test only)
#
# Output: the container name, the URL, and the secrets file PATH (not its content).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
module="$repo/integrations/drupal/foliwake"
state="${FOLIWAKE_DEMO_STATE_DIR:-$HOME/.foliwake-demo/drupal-editor}"
port="${FOLIWAKE_DRUPAL_PORT:-18889}"
image="${FOLIWAKE_DRUPAL_IMAGE:-drupal-umami-demo:snapshot}"
prefix="foliwake-test-drupal-editor-"

[ -d "$module" ] || { echo "module not found: $module" >&2; exit 1; }
umask 077
mkdir -p "$state"
chmod 700 "$state"

secrets="$state/secrets.env"
if [ ! -s "$secrets" ]; then
  {
    echo "FOLIWAKE_FRESHNESS_TOKEN=$(openssl rand -hex 32)"
    echo "FOLIWAKE_SERVICE_TOKEN=$(openssl rand -hex 32)"
  } >"$secrets"
fi
chmod 600 "$secrets"

# Non-secret runtime settings, written when a container is created.
config="$state/config.env"
write_config() {
  {
    echo "FOLIWAKE_ORIGIN=${FOLIWAKE_ORIGIN:-http://host.docker.internal:18890}"
    echo "FOLIWAKE_CONNECTION=${FOLIWAKE_CONNECTION:-umami}"
    echo "FOLIWAKE_ALLOW_DEV_ORIGIN=${FOLIWAKE_ALLOW_DEV_ORIGIN:-1}"
    # ONE worker on purpose: Drupal never waits for Foliwake's background
    # work and Foliwake never calls Drupal from a request handler, so a
    # single-threaded server must be enough (the demo proves it).
    echo "PHP_CLI_SERVER_WORKERS=${PHP_CLI_SERVER_WORKERS:-1}"
  } >"$config"
}

name=""
if [ -s "$state/container" ]; then
  name="$(cat "$state/container")"
  case "$name" in "$prefix"*) ;; *) echo "refusing unexpected container name in $state/container" >&2; exit 1 ;; esac
  if ! docker inspect "$name" >/dev/null 2>&1; then name=""; fi
fi

if [ -z "$name" ]; then
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $port is in use; set FOLIWAKE_DRUPAL_PORT" >&2; exit 1; fi
  name="$prefix$(openssl rand -hex 4)"
  write_config
  docker run -d --name "$name" \
    --label foliwake-test=drupal-editor \
    -p "127.0.0.1:$port:8888" \
    --add-host host.docker.internal:host-gateway \
    -v "$module:/opt/drupal/web/modules/custom/foliwake:ro" \
    -v "$here/container-start.sh:/opt/foliwake-demo/container-start.sh:ro" \
    --env-file "$secrets" --env-file "$config" \
    "$image" sh /opt/foliwake-demo/container-start.sh >/dev/null
  echo "$name" >"$state/container"
  echo "$port" >"$state/port"
else
  docker start "$name" >/dev/null
  port="$(cat "$state/port" 2>/dev/null || echo "$port")"
fi

# Wait for the built-in server.
for _ in $(seq 1 90); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$port/user/login" 2>/dev/null; then break; fi
  sleep 1
done
curl -fsS -o /dev/null "http://127.0.0.1:$port/user/login" || { echo "Drupal did not come up; see: docker logs $name" >&2; exit 1; }

docker exec -w /opt/drupal "$name" vendor/bin/drush -y en foliwake >/dev/null 2>&1 || { echo "drush en foliwake failed; run: docker exec -w /opt/drupal $name vendor/bin/drush en foliwake" >&2; exit 1; }
docker exec -w /opt/drupal "$name" vendor/bin/drush cr >/dev/null 2>&1

echo "container: $name"
echo "url:       http://127.0.0.1:$port"
echo "secrets:   $secrets (FOLIWAKE_FRESHNESS_TOKEN, FOLIWAKE_SERVICE_TOKEN; not printed)"
echo "login:     docker exec -w /opt/drupal $name vendor/bin/drush uli --uri=http://127.0.0.1:$port"
