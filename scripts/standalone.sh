#!/usr/bin/env bash
# Disposable loopback-only PostgreSQL. Never targets an existing instance.
set -euo pipefail
cd "$(dirname "$0")/.."
image='postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93'
containers=()
cleanup() {
  for id in "${containers[@]}"; do
    docker stop --timeout 5 "$id" >/dev/null
  done
}
trap cleanup EXIT
trap 'exit 130' INT TERM
start_server() {
  local id port attempt
  id="$(docker run --detach --rm --publish 127.0.0.1::5432 \
    --env POSTGRES_PASSWORD=fixture-only --env POSTGRES_DB=optimizer "$image" "$@")"
  containers+=("$id")
  port="$(docker port "$id" 5432/tcp)"
  [[ "$port" =~ ^127\.0\.0\.1:[0-9]+$ ]]
  for attempt in {1..60}; do
    if docker exec "$id" pg_isready -q -h 127.0.0.1 -U postgres -d optimizer; then
      local_url="postgres://postgres:fixture-only@${port}/optimizer"
      return
    fi
    sleep 1
  done
  echo "The isolated database did not start" >&2
  return 1
}
start_server -c wal_level=minimal -c max_wal_senders=0 -c max_replication_slots=0 -c archive_mode=off
export FJELL_OPTIMIZER_PG="$local_url"
case "${1:-test}" in
  test)
    start_server
    export FJELL_OPTIMIZER_REPLICATION_PG="$local_url"
    npm run coverage
    node tests/replication-disabled.mjs
    ;;
  benchmark) node examples/benchmark.mjs ;;
  *) echo "Expected test or benchmark" >&2; exit 2 ;;
esac
