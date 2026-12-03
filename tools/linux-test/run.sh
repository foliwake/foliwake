#!/bin/sh
# Full test suite of this repository on Linux (merge preparation, 2026-10-20).
#
#   tools/linux-test/run.sh <work-dir> <log-prefix>
#
# <work-dir>: a scratch directory OUTSIDE the repository; each run uses a new
# subdirectory run-<timestamp>-<pid> (delete old ones yourself). The
# repository is copied there on the host (rsync, without .git, node_modules,
# dist, .env*, state/ and native/linux-*), then mounted into the container
# at the SAME absolute path, so paths the tests hand to Docker bind mounts
# exist for the Docker daemon too. Inside the container (image built from
# tools/linux-test/Dockerfile, pinned by digest): `pnpm install
# --frozen-lockfile` (Linux native bindings, never macOS node_modules),
# `pnpm build`, then two runs as the unprivileged image user `pwuser`, both
# through tools/test-run.mjs (temporary host ledger + per-user ledger guard):
#
#   A  every test file except the six that start Docker containers —
#      no Docker socket;
#   B  only those six files (phase-2 dedicated store, Varnish, multi-site
#      cache, cache:up, VCL permission reviews) — WITH the host Docker socket
#      (/var/run/docker.sock) and the Docker CLI. Deliberate test-environment
#      exception: the socket gives the container control of the host Docker;
#      the tests create only their own foliwake-test-* / compose containers.
#
# Both runs use --network host (the Linux VM's network: the shared SeaweedFS
# on 127.0.0.1:8333 and ports published by test containers are reachable as
# on macOS) and FOLIWAKE_TEST_BROWSER_CHANNEL=chromium (the image's Chromium;
# Google Chrome has no linux-arm64 build). No --privileged, no home,
# credential, SSH or cloud-config mounts. The repository itself is only read.
set -eu
# Exit status: 0 only when the install/build and both runs exit 0; 1 otherwise
# (summaries of both runs are printed in every case).
REPO=$(cd "$(dirname "$0")/../.." && pwd)
BASE=${1:?work dir}; LOG=${2:?log prefix}
# A new directory per run: the VM file sharing can serve stale entries for a
# path that was deleted and created again on the host.
WORK=$BASE/run-$(date +%Y%m%d%H%M%S)-$$
IMAGE=foliwake-linux-test:pw1.64.1-docker29.4.0-pnpm10.33.0
case "$BASE" in "$REPO"*) echo "work dir must be outside the repository" >&2; exit 2;; esac
docker build -q -t "$IMAGE" "$REPO/tools/linux-test" >/dev/null
mkdir -p "$WORK/repo" "$WORK/tmp" "$WORK/pnpm-store" "$WORK/home"
rsync -a --exclude .git --exclude node_modules --exclude /dist --exclude '.env*' --exclude /state --exclude '/native/linux-*' --exclude '.foliwake-build.lock' "$REPO/" "$WORK/repo/"
chmod -R a+rwX "$WORK"
DOCKER_FILES='test/acceptance/phase-2.test.js test/integration/varnish.test.js test/integration/multisite-cache.test.js test/integration/cache-up.test.js test/review/vcl-permissions.test.js test/review/vcl-linux-uid.test.js'
common="--rm --init --network host --user pwuser -e HOME=$WORK/home -e TMPDIR=$WORK/tmp -e npm_config_store_dir=$WORK/pnpm-store -e FOLIWAKE_TEST_BROWSER_CHANNEL=chromium -v $WORK:$WORK -w $WORK/repo"
# FOLIWAKE_TEST_CONCURRENCY (tools/test-run.mjs) is forwarded to both runs when set.
case "${FOLIWAKE_TEST_CONCURRENCY:-}" in
  '') ;;
  *[!0-9]*|0*) echo "FOLIWAKE_TEST_CONCURRENCY must be a positive integer" >&2; exit 2 ;;
  *) common="$common -e FOLIWAKE_TEST_CONCURRENCY=$FOLIWAKE_TEST_CONCURRENCY" ;;
esac
header='echo "# container: $(uname -srm) node $(node -v) pnpm $(pnpm -v) $(git --version) docker-cli $(docker --version 2>/dev/null | cut -d" " -f3 | tr -d ,) store $(node -e "fetch(\"http://127.0.0.1:8333/\").then(r=>console.log(r.status),e=>console.log(e.cause?.code||e.message))")"'
# Install + build (no socket).
docker run $common --name foliwake-test-linux-build-$$ "$IMAGE" sh -c "$header; pnpm install --frozen-lockfile && pnpm build && echo '# linux install+build: ok'" > "$LOG-build.log" 2>&1 || { tail -30 "$LOG-build.log"; exit 1; }
grep -E '^# ' "$LOG-build.log"
# Run A: everything but the Docker-starting files, no socket.
# TMPDIR=/tmp (container-local): Chromium's singleton socket path must stay short.
# Each part's exit status is kept (a failing build inside a run fails that run); both parts always run.
status_a=0
docker run $common -e TMPDIR=/tmp --name foliwake-test-linux-a-$$ "$IMAGE" sh -c "$header; find test -name '*.test.js' | sort | grep -v -x -F -e $(echo $DOCKER_FILES | sed 's/ / -e /g') > $WORK/tmp/files-a; node tools/build.mjs --if-stale && xargs node tools/test-run.mjs < $WORK/tmp/files-a" > "$LOG-a.log" 2>&1 || status_a=$?
# Run B: the Docker-starting files, with the host Docker socket (deliberate exception).
# TMPDIR stays under <work-dir>: temporary files these tests create are bind-mounted by the daemon.
status_b=0
docker run $common --group-add 0 -v /var/run/docker.sock:/var/run/docker.sock --name foliwake-test-linux-b-$$ "$IMAGE" sh -c "$header; node tools/build.mjs --if-stale && node tools/test-run.mjs $DOCKER_FILES" > "$LOG-b.log" 2>&1 || status_b=$?
for part in a b; do
  eval "status=\$status_$part"
  echo "== run $part: exit $status"
  grep -E '^(# container|ℹ (tests|suites|pass|fail|cancelled|skipped|todo) )' "$LOG-$part.log" || echo "(no test summary in $LOG-$part.log)"
done
# Non-zero when either part failed: never a green gate over failing tests.
if [ "$status_a" -ne 0 ] || [ "$status_b" -ne 0 ]; then
  echo "linux-test: FAILED (run A exit $status_a, run B exit $status_b)" >&2
  exit 1
fi
echo "linux-test: passed (run A and run B exit 0)"
